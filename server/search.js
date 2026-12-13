import { toVectorLiteral } from './embeddings.js';

const CHUNK_TARGET_CHARS = 700;
const CANDIDATES_PER_RETRIEVER = 30;
const MAX_RESULTS = 8;
const RRF_K = 60;
// Calibrated on the golden set in tests/search.test.js. Below MIN_SEMANTIC_SCORE a semantic match
// is treated as "no evidence" rather than shown as an answer.
export const MIN_SEMANTIC_SCORE = 0.25;
const STRONG_SEMANTIC_SCORE = 0.45;
const QUERY_EMBED_TIMEOUT_MS = 1500;
const MAX_REPAIRS_PER_SEARCH = 3;

// Every document the caller may read. It is used *inside* each retrieval query so filtering happens
// before ranking and LIMIT: exact search over the caller's own corpus, so access control can never
// shrink the candidate pool after the fact (the "effective k after filtering" failure).
const ACCESSIBLE_CTE = `
  accessible AS (
    SELECT d.id FROM documents d
    LEFT JOIN document_shares s ON s.document_id = d.id AND s.user_id = $1::int
    WHERE d.owner_id = $1::int OR s.user_id IS NOT NULL
  )`;

const SEMANTIC_SQL = `
  WITH ${ACCESSIBLE_CTE}
  SELECT c.document_id, c.text, 1 - (c.embedding <=> $2::vector) AS score
  FROM document_chunks c
  JOIN accessible a ON a.id = c.document_id
  JOIN documents d ON d.id = c.document_id AND d.indexed_version = c.content_version
  WHERE c.embedding IS NOT NULL
  ORDER BY c.embedding <=> $2::vector
  LIMIT ${CANDIDATES_PER_RETRIEVER}`;

const LEXICAL_SQL = `
  WITH ${ACCESSIBLE_CTE}, query AS (SELECT websearch_to_tsquery('english', $2::text) AS terms)
  SELECT c.document_id, c.text, ts_rank(to_tsvector('english', c.text), query.terms) AS score
  FROM document_chunks c
  JOIN accessible a ON a.id = c.document_id
  JOIN documents d ON d.id = c.document_id AND d.indexed_version = c.content_version, query
  WHERE to_tsvector('english', c.text) @@ query.terms
  ORDER BY score DESC
  LIMIT ${CANDIDATES_PER_RETRIEVER}`;

// Hydrates result metadata and, in the same step, re-verifies access: any candidate the caller
// cannot read is dropped and counted as a security violation (output guardrail).
const HYDRATE_SQL = `
  SELECT d.id, d.title, d.version, d.indexed_version, d.updated_at, owner.name AS owner_name,
         CASE WHEN d.owner_id = $1::int THEN 'owner' ELSE s.role END AS role
  FROM documents d
  JOIN users owner ON owner.id = d.owner_id
  LEFT JOIN document_shares s ON s.document_id = d.id AND s.user_id = $1::int
  WHERE d.id = ANY($2::uuid[]) AND (d.owner_id = $1::int OR s.user_id IS NOT NULL)`;

const NEEDS_REPAIR_SQL = `
  WITH ${ACCESSIBLE_CTE}
  SELECT d.id FROM documents d JOIN accessible a ON a.id = d.id
  WHERE d.indexed_version < d.version
     OR ($2::boolean AND EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id AND c.embedding IS NULL))
  LIMIT ${MAX_REPAIRS_PER_SEARCH}`;

// Replaces a document's chunks in one statement, tagged with the version they were built from.
// Search only trusts chunks whose content_version equals the document's indexed_version, so a job
// that loses a race with a newer save can't surface stale text; the next index run cleans up.
// (A FOR UPDATE lock here would hide the INSERT from the row being updated in the same statement.)
const REPLACE_CHUNKS_SQL = `
  WITH current AS (
    SELECT id FROM documents WHERE id = $1::uuid AND version = $2::int
  ), removed AS (
    DELETE FROM document_chunks WHERE document_id = $1::uuid AND EXISTS (SELECT 1 FROM current)
  ), inserted AS (
    INSERT INTO document_chunks (document_id, chunk_index, content_version, text, embedding)
    SELECT $1::uuid, (u.ord - 1)::int, $2::int, u.text, u.embedding::vector
    FROM unnest($3::text[], $4::text[]) WITH ORDINALITY AS u(text, embedding, ord)
    WHERE EXISTS (SELECT 1 FROM current)
  )
  UPDATE documents SET indexed_version = $2::int WHERE id = $1::uuid AND version = $2::int
  RETURNING id`;

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };

export function htmlToText(html) {
  return html
    .replace(/<(br|\/p|\/h[1-6]|\/li|\/blockquote|\/pre)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#39|amp|lt|gt|quot|nbsp);/g, (match, entity) =>
      entity in ENTITIES ? ENTITIES[entity] : entity.startsWith('#') ? String.fromCharCode(Number(entity.slice(1))) : match,
    )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function chunkDocument(title, html) {
  const lines = htmlToText(html).split('\n').map((line) => line.trim()).filter(Boolean);
  const chunks = [];
  let current = `${title}.`;
  for (const line of lines) {
    if (current.length + line.length + 1 > CHUNK_TARGET_CHARS && current.length > 0) {
      chunks.push(current);
      current = '';
    }
    current = current ? `${current}\n${line}` : line;
  }
  if (current) chunks.push(current);
  return chunks;
}

function snippet(text, query) {
  const flat = text.replace(/\s+/g, ' ').trim();
  const firstTerm = query.toLowerCase().match(/[a-z0-9]{3,}/)?.[0];
  const at = firstTerm ? flat.toLowerCase().indexOf(firstTerm) : -1;
  const start = Math.max(0, at - 60);
  const piece = flat.slice(start, start + 220);
  return `${start > 0 ? '…' : ''}${piece}${start + 220 < flat.length ? '…' : ''}`;
}

export function createSearch({ db, embedder, queryCache, metrics, logger, runInBackground }) {
  const pending = new Set();

  async function indexDocument(documentId) {
    const [row] = await db.query('SELECT id, title, content, version FROM documents WHERE id = $1::uuid', [documentId]);
    if (!row) return 'gone';
    const chunks = chunkDocument(row.title, row.content);
    let vectors = chunks.map(() => null);
    if (embedder) {
      try {
        vectors = (await embedder.embed(chunks)).map(toVectorLiteral);
        metrics.increment('index_embedded_chunks', chunks.length);
      } catch (error) {
        // Degrade mode: store chunks without vectors; keyword search still finds them and the next
        // search repairs the missing embeddings.
        metrics.increment('index_embed_failures');
        logger.warn({ message: 'embedding failed during indexing', documentId, reason: error.message });
      }
    }
    const written = await db.query(REPLACE_CHUNKS_SQL, [documentId, Number(row.version), chunks, vectors]);
    metrics.increment(written.length === 1 ? 'index_updates' : 'index_skipped_newer_version');
    return written.length === 1 ? 'indexed' : 'superseded';
  }

  // Coalesced per document: autosave fires about once a second while someone types, and
  // re-embedding the whole document for every save would multiply model cost and contend with
  // saves. At most one run is in flight per document; saves that land meanwhile collapse into a
  // single follow-up run that reads the latest version.
  const inFlight = new Map();

  function scheduleIndex(documentId) {
    const current = inFlight.get(documentId);
    if (current) {
      current.rerun = true;
      metrics.increment('index_coalesced');
      return current.job;
    }
    const entry = { rerun: false, job: null };
    const run = async () => {
      do {
        entry.rerun = false;
        try {
          await indexDocument(documentId);
        } catch (error) {
          metrics.increment('index_failures');
          logger.error({ message: 'indexing failed', documentId, reason: error.message });
        }
      } while (entry.rerun);
    };
    entry.job = run().finally(() => {
      inFlight.delete(documentId);
      pending.delete(entry.job);
    });
    inFlight.set(documentId, entry);
    pending.add(entry.job);
    runInBackground(entry.job);
    return entry.job;
  }

  async function embedQuery(query, timings) {
    if (!embedder) return { vector: null, reason: 'embeddings_not_configured' };
    const started = performance.now();
    try {
      const cached = await queryCache.get(embedder.name, query);
      if (cached) return { vector: cached, reason: 'cache' };
      const [vector] = await embedder.embed([query], { timeoutMs: QUERY_EMBED_TIMEOUT_MS });
      await queryCache.set(embedder.name, query, vector);
      return { vector, reason: 'model' };
    } catch (error) {
      metrics.increment('search_embed_failures');
      logger.warn({ message: 'query embedding failed; keyword-only search', reason: error.message });
      return { vector: null, reason: 'embedding_unavailable' };
    } finally {
      timings.push(['embed', performance.now() - started]);
    }
  }

  async function search({ userId, query, timings = [] }) {
    const { vector, reason } = await embedQuery(query, timings);

    const dbStarted = performance.now();
    const [semantic, lexical] = await Promise.all([
      vector ? db.query(SEMANTIC_SQL, [userId, toVectorLiteral(vector)]) : Promise.resolve([]),
      db.query(LEXICAL_SQL, [userId, query]),
    ]);

    // Reciprocal rank fusion over documents (best chunk per document per retriever).
    const byDocument = new Map();
    const fuse = (rows, kind) => {
      const seen = new Set();
      rows.forEach((row) => {
        if (seen.has(row.document_id)) return;
        seen.add(row.document_id);
        const rank = seen.size;
        const entry = byDocument.get(row.document_id) ?? { documentId: row.document_id, fused: 0, semanticScore: null, keyword: false, text: row.text };
        entry.fused += 1 / (RRF_K + rank);
        if (kind === 'semantic') {
          entry.semanticScore = Number(row.score);
          if (!entry.keyword) entry.text = row.text;
        } else {
          entry.keyword = true;
          entry.text = row.text;
        }
        byDocument.set(row.document_id, entry);
      });
    };
    fuse(semantic, 'semantic');
    fuse(lexical, 'lexical');

    // "No evidence" is a first-class answer: weak semantic neighbours with no keyword support are
    // dropped instead of being presented as matches.
    const candidates = [...byDocument.values()]
      .filter((entry) => entry.keyword || (entry.semanticScore ?? 0) >= MIN_SEMANTIC_SCORE)
      .sort((left, right) => right.fused - left.fused)
      .slice(0, MAX_RESULTS);

    let results = [];
    if (candidates.length > 0) {
      const hydrated = await db.query(HYDRATE_SQL, [userId, candidates.map((entry) => entry.documentId)]);
      const allowed = new Map(hydrated.map((row) => [row.id, row]));
      const violations = candidates.filter((entry) => !allowed.has(entry.documentId));
      if (violations.length > 0) {
        metrics.increment('search_access_violations', violations.length);
        logger.error({ message: 'search returned documents outside caller access; dropped', userId, count: violations.length });
      }
      results = candidates
        .filter((entry) => allowed.has(entry.documentId))
        .map((entry) => {
          const row = allowed.get(entry.documentId);
          return {
            documentId: row.id,
            title: row.title,
            role: row.role,
            owner: row.owner_name,
            snippet: snippet(entry.text, query),
            match: entry.keyword && entry.semanticScore !== null ? 'semantic+keyword' : entry.keyword ? 'keyword' : 'semantic',
            confidence:
              entry.semanticScore !== null && entry.semanticScore >= STRONG_SEMANTIC_SCORE ? 'strong' : entry.keyword ? 'keyword' : 'related',
            score: entry.semanticScore !== null ? Math.round(entry.semanticScore * 1000) / 1000 : null,
            stale: Number(row.indexed_version) < Number(row.version),
          };
        });
    }

    // Explicit invalidation: stale or half-embedded documents found while searching get re-indexed.
    const embedderHealthy = Boolean(embedder) && embedder.state !== 'open';
    const repairs = await db.query(NEEDS_REPAIR_SQL, [userId, embedderHealthy]);
    for (const row of repairs) scheduleIndex(row.id);
    timings.push(['db', performance.now() - dbStarted]);

    metrics.increment(results.length === 0 ? 'search_no_evidence' : 'search_answered');
    return {
      results,
      evidence: results.length === 0 ? 'none' : results.some((result) => result.confidence === 'strong' || result.confidence === 'keyword') ? 'strong' : 'weak',
      mode: vector ? 'hybrid' : 'keyword',
      modeReason: reason,
      reindexing: repairs.length,
    };
  }

  return {
    search,
    scheduleIndex,
    indexDocument,
    drain: () => Promise.all([...pending]),
  };
}
