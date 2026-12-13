import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApp } from './helpers.js';
import { createRateLimiter } from '../server/rateLimit.js';
import { createMetrics, createLogger } from '../server/observability.js';
import { chunkDocument, htmlToText } from '../server/search.js';
import { withCircuitBreaker } from '../server/embeddings.js';

// Golden retrieval set: each query has exactly one document that should come back in the top 3.
// A change to chunking, fusion, thresholds or the embedder that drops recall@3 below the target
// fails CI (the retrieval regression gate). Production recall with the real model is checked by
// `npm run probe`, which searches the live deployment.
const GOLDEN_DOCUMENTS = [
  { key: 'security', title: 'Client security review', html: '<h1>Security review</h1><p>Encryption at rest, SSO with Okta, audit logging and data retention for the hospital client.</p>' },
  { key: 'onboarding', title: 'New hire onboarding', html: '<p>Laptop setup, Slack channels, first week schedule and buddy assignments for new consultants.</p>' },
  { key: 'pricing', title: 'Pricing proposal', html: '<h2>Pricing</h2><ul><li><p>Discovery workshop fixed fee</p></li><li><p>Implementation billed monthly per engineer</p></li></ul>' },
  { key: 'retro', title: 'Sprint retrospective', html: '<p>What went well: shipping the importer. What to improve: flaky tests and late code reviews.</p>' },
  { key: 'llm', title: 'LLM evaluation plan', html: '<p>Golden datasets, graders, regression gates and drift monitoring for the support chatbot.</p>' },
];
const GOLDEN_QUERIES = [
  { query: 'audit logging and encryption', expect: 'security' },
  { query: 'SSO Okta', expect: 'security' },
  { query: 'laptop setup first week', expect: 'onboarding' },
  { query: 'monthly billing per engineer', expect: 'pricing' },
  { query: 'discovery workshop fee', expect: 'pricing' },
  { query: 'flaky tests code reviews', expect: 'retro' },
  { query: 'golden datasets graders', expect: 'llm' },
  { query: 'drift monitoring chatbot', expect: 'llm' },
];
const RECALL_AT_3_TARGET = 0.85;

let harness;
let alice;
let bob;
let carol;
const ids = {};

beforeAll(async () => {
  harness = await startTestApp();
  alice = await harness.signIn('alice@example.com');
  bob = await harness.signIn('bob@example.com');
  carol = await harness.signIn('carol@example.com');
  for (const document of GOLDEN_DOCUMENTS) {
    const created = await alice.post('/api/documents').send({ title: document.title });
    ids[document.key] = created.body.document.id;
    await alice.patch(`/api/documents/${ids[document.key]}`).send({ content: document.html, baseVersion: 1 });
  }
  await harness.drain();
});

afterAll(() => harness.close());

describe('retrieval quality gate', () => {
  it(`keeps recall@3 on the golden set at or above ${RECALL_AT_3_TARGET * 100}%`, async () => {
    let hits = 0;
    const misses = [];
    for (const { query, expect: expected } of GOLDEN_QUERIES) {
      const { body } = await alice.get(`/api/search?q=${encodeURIComponent(query)}`);
      const top3 = body.results.slice(0, 3).map((result) => result.documentId);
      if (top3.includes(ids[expected])) hits += 1;
      else misses.push(query);
    }
    const recall = hits / GOLDEN_QUERIES.length;
    expect(recall, `missed: ${misses.join(' | ')}`).toBeGreaterThanOrEqual(RECALL_AT_3_TARGET);
  });

  it('answers "no evidence" instead of returning weak matches', async () => {
    const { body } = await alice.get('/api/search?q=quantum%20giraffe%20volcano');
    expect(body).toMatchObject({ results: [], evidence: 'none' });
  });
});

describe('permission-aware retrieval', () => {
  it("never returns a document the caller can't read, even when it is the best match", async () => {
    const secret = await carol.post('/api/documents').send({ title: 'Zephyr acquisition memo' });
    await carol.patch(`/api/documents/${secret.body.document.id}`).send({ content: '<p>Zephyr acquisition terms and board vote.</p>', baseVersion: 1 });
    await harness.drain();

    const asAlice = await alice.get('/api/search?q=zephyr%20acquisition');
    expect(asAlice.body.results.map((result) => result.documentId)).not.toContain(secret.body.document.id);

    await carol.put(`/api/documents/${secret.body.document.id}/shares`).send({ email: 'bob@example.com', role: 'viewer' });
    const asBob = await bob.get('/api/search?q=zephyr%20acquisition');
    expect(asBob.body.results[0]).toMatchObject({ documentId: secret.body.document.id, role: 'viewer', owner: 'Carol Okafor' });

    await carol.delete(`/api/documents/${secret.body.document.id}/shares/${bob.user.id}`);
    const afterRevoke = await bob.get('/api/search?q=zephyr%20acquisition');
    expect(afterRevoke.body.results.map((result) => result.documentId)).not.toContain(secret.body.document.id);
  });

  it('reflects edits after re-indexing and forgets the old text', async () => {
    const { body } = await alice.get(`/api/documents/${ids.retro}`);
    await alice.patch(`/api/documents/${ids.retro}`).send({ content: '<p>Kanban board migration to Linear.</p>', baseVersion: body.document.version });
    await harness.drain();
    const fresh = await alice.get('/api/search?q=kanban%20linear');
    expect(fresh.body.results[0]).toMatchObject({ documentId: ids.retro, stale: false });
    const old = await alice.get('/api/search?q=flaky%20tests%20code%20reviews');
    expect(old.body.results.map((result) => result.documentId)).not.toContain(ids.retro);
  });
});

describe('search guardrails and latency attribution', () => {
  it('validates the query', async () => {
    expect((await alice.get('/api/search')).body.error.code).toBe('invalid_query');
    expect((await alice.get('/api/search?q=a')).body.error.code).toBe('query_too_short');
    expect((await alice.get(`/api/search?q=${'x'.repeat(201)}`)).body.error.code).toBe('query_too_long');
    expect((await alice.get('/api/search?q=a&q=b')).body.error.code).toBe('invalid_query');
    expect((await harness.anonymous.get('/api/search?q=security')).status).toBe(401);
  });

  it('reports embed and db stages in Server-Timing', async () => {
    const response = await alice.get('/api/search?q=pricing%20proposal');
    expect(response.headers['server-timing']).toMatch(/app;dur=.*embed;dur=.*db;dur=/);
  });
});

describe('degrade modes', () => {
  it('falls back to keyword search when the embedding model fails', async () => {
    const failing = { name: 'failing', embed: async () => Promise.reject(new Error('gateway down')) };
    const degraded = await startTestApp({ embedder: failing });
    const dana = await degraded.signIn('alice@example.com');
    const created = await dana.post('/api/documents').send({ title: 'Escalation runbook' });
    await dana.patch(`/api/documents/${created.body.document.id}`).send({ content: '<p>Pager rotation and incident escalation steps.</p>', baseVersion: 1 });
    await degraded.drain();
    const { body } = await dana.get('/api/search?q=incident%20escalation');
    expect(body).toMatchObject({ mode: 'keyword', modeReason: 'embedding_unavailable' });
    expect(body.results[0]).toMatchObject({ documentId: created.body.document.id, match: 'keyword' });
    const metrics = (await degraded.anonymous.get('/api/metrics')).body.counters;
    expect(metrics.index_embed_failures).toBeGreaterThan(0);
    await degraded.close();
  });

  it('rate limiting falls back to memory when Redis errors or is slow, and still enforces limits', async () => {
    const metrics = createMetrics();
    const broken = { evalsha: () => Promise.reject(new Error('ECONNRESET')), eval: () => Promise.reject(new Error('ECONNRESET')) };
    const hanging = { evalsha: () => new Promise(() => {}), eval: () => new Promise(() => {}) };
    for (const redis of [broken, hanging]) {
      const limiter = createRateLimiter({ redis, metrics, logger: createLogger({ silent: true }) });
      const results = [];
      for (let attempt = 0; attempt < 3; attempt += 1) results.push(await limiter.check('test', `key-${results.length}-${Math.random()}`.slice(0, 0) + 'same', 2, 60));
      expect(results.map((result) => result.allowed)).toEqual([true, true, false]);
      expect(results.every((result) => result.source === 'memory')).toBe(true);
    }
    expect(metrics.snapshot().counters.ratelimit_degraded).toBe(6);
  });
});

describe('indexing cost control', () => {
  it('coalesces a burst of autosaves instead of re-embedding the document on every save', async () => {
    let embedCalls = 0;
    const counting = { name: 'counting', embed: async (texts) => { embedCalls += 1; await new Promise((resolve) => setTimeout(resolve, 20)); return texts.map(() => new Array(512).fill(0.01)); } };
    const app = await startTestApp({ embedder: counting });
    const dana = await app.signIn('alice@example.com');
    const created = await dana.post('/api/documents').send({ title: 'Burst' });
    await app.drain();
    embedCalls = 0;
    let version = created.body.document.version;
    for (let index = 0; index < 20; index += 1) {
      const saved = await dana.patch(`/api/documents/${created.body.document.id}`).send({ content: `<p>typing ${index}</p>`, baseVersion: version });
      version = saved.body.document.version;
    }
    await app.drain();
    // One run in flight plus one queued rerun: 20 saves collapse into a handful of runs (4 here),
    // and the final index still reflects the last save.
    expect(embedCalls).toBeGreaterThan(0);
    expect(embedCalls).toBeLessThanOrEqual(6);
    const { body } = await dana.get('/api/search?q=typing%2019');
    expect(body.results[0]).toMatchObject({ documentId: created.body.document.id, stale: false });
    await app.close();
  });
});

describe('embedding circuit breaker', () => {
  it('stops calling a failing model after 3 failures, then probes again after the cooldown', async () => {
    let clock = 0;
    let calls = 0;
    const metrics = createMetrics();
    const flaky = { name: 'flaky', embed: async () => { calls += 1; throw new Error('403'); } };
    const guarded = withCircuitBreaker(flaky, { metrics, now: () => clock });
    for (let attempt = 0; attempt < 10; attempt += 1) await guarded.embed(['x']).catch(() => {});
    expect(calls).toBe(3);
    expect(guarded.state).toBe('open');
    expect(metrics.snapshot().counters).toMatchObject({ embed_breaker_opened: 1, embed_breaker_short_circuits: 7 });
    clock = 61_000;
    await guarded.embed(['x']).catch(() => {});
    expect(calls).toBe(4);
  });
});

describe('chunking', () => {
  it('turns editor HTML into readable text and bounded chunks that start with the title', () => {
    expect(htmlToText('<h1>A &amp; B</h1><p>one<br>two</p><ul><li><p>x</p></li></ul>')).toBe('A & B\none\ntwo\nx');
    const chunks = chunkDocument('Plan', `<p>${'word '.repeat(400)}</p><p>${'tail '.repeat(50)}</p>`);
    expect(chunks[0].startsWith('Plan.')).toBe(true);
    expect(chunks.length).toBeGreaterThan(1);
  });
});
