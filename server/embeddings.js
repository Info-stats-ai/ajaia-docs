import { createHash } from 'node:crypto';

export const EMBEDDING_DIMENSIONS = 512;
export const EMBEDDING_MODEL = 'openai/text-embedding-3-small';
const GATEWAY_URL = 'https://ai-gateway.vercel.sh/v1/embeddings';
const QUERY_CACHE_TTL_SECONDS = 24 * 60 * 60;

// Embeddings go through Vercel's AI Gateway. On Vercel the deployment authenticates with its own
// OIDC token, so there is no API key to manage; locally, AI_GATEWAY_API_KEY enables it. With
// neither, createEmbedder returns null and search runs keyword-only (the documented degrade mode).
async function gatewayToken(env) {
  if (env.AI_GATEWAY_API_KEY) return env.AI_GATEWAY_API_KEY;
  const { getVercelOidcToken } = await import('@vercel/oidc');
  return getVercelOidcToken();
}

function gatewayEmbedder({ env, metrics }) {
  return {
    name: EMBEDDING_MODEL,
    async embed(texts, { timeoutMs = 4000 } = {}) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(GATEWAY_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${await gatewayToken(env)}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: EMBEDDING_MODEL, input: texts, dimensions: EMBEDDING_DIMENSIONS }),
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`embedding gateway returned ${response.status}`);
        const body = await response.json();
        metrics.increment('embed_tokens', body.usage?.total_tokens ?? 0);
        const vectors = body.data.sort((left, right) => left.index - right.index).map((item) => item.embedding);
        // Output guardrail on a third-party response: wrong shape means we store nothing.
        if (vectors.length !== texts.length || vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)) {
          throw new Error('embedding gateway returned vectors of the wrong shape');
        }
        return vectors;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

// Deterministic bag-of-words hashing embedder for tests and the latency gate: no network, stable
// output, and cosine similarity still reflects word overlap.
export function hashingEmbedder() {
  const vectorFor = (text) => {
    const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
    for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      const stem = word.length > 4 ? word.replace(/(ing|ed|es|s)$/, '') : word;
      const hash = createHash('sha1').update(stem).digest();
      vector[hash.readUInt16BE(0) % EMBEDDING_DIMENSIONS] += hash[2] % 2 === 0 ? 1 : -1;
    }
    const norm = Math.hypot(...vector) || 1;
    return vector.map((value) => value / norm);
  };
  return { name: 'hashing-test-embedder', embed: async (texts) => texts.map(vectorFor) };
}

// Circuit breaker around the model: after BREAKER_THRESHOLD consecutive failures it stops calling
// the provider for BREAKER_COOLDOWN_MS and fails fast instead, so an outage (or a 403 from an
// account without AI Gateway enabled) can't turn every search into slow, billable retries.
const BREAKER_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 60_000;

export function withCircuitBreaker(embedder, { metrics, now = () => Date.now() }) {
  let consecutiveFailures = 0;
  let openUntil = 0;
  return {
    name: embedder.name,
    get state() {
      return now() < openUntil ? 'open' : 'closed';
    },
    async embed(texts, options) {
      if (now() < openUntil) {
        metrics.increment('embed_breaker_short_circuits');
        throw new Error('embedding circuit breaker open');
      }
      try {
        const vectors = await embedder.embed(texts, options);
        consecutiveFailures = 0;
        return vectors;
      } catch (error) {
        consecutiveFailures += 1;
        if (consecutiveFailures >= BREAKER_THRESHOLD) {
          openUntil = now() + BREAKER_COOLDOWN_MS;
          consecutiveFailures = 0;
          metrics.increment('embed_breaker_opened');
        }
        throw error;
      }
    },
  };
}

export function createEmbedder({ env, metrics }) {
  if (env.EMBEDDINGS === 'off') return null;
  if (env.EMBEDDINGS === 'hashing') return hashingEmbedder();
  if (env.AI_GATEWAY_API_KEY || env.VERCEL) return withCircuitBreaker(gatewayEmbedder({ env, metrics }), { metrics });
  return null;
}

// Query embeddings are cached (Redis across instances, memory as fallback): repeated searches
// cost nothing and skip the slowest stage of the search path.
export function createQueryEmbeddingCache({ redis, metrics }) {
  const memory = new Map();
  const keyFor = (model, text) => `ajaia:qe:${createHash('sha256').update(`${model}\u0000${text}`).digest('hex')}`;

  return {
    async get(model, text) {
      const key = keyFor(model, text);
      if (memory.has(key)) {
        metrics.increment('embed_cache_hits');
        return memory.get(key);
      }
      if (!redis) return null;
      try {
        const cached = await redis.get(key);
        if (cached) {
          metrics.increment('embed_cache_hits');
          const vector = typeof cached === 'string' ? JSON.parse(cached) : cached;
          memory.set(key, vector);
          return vector;
        }
      } catch {
        metrics.increment('embed_cache_errors');
      }
      return null;
    },
    async set(model, text, vector) {
      const key = keyFor(model, text);
      memory.set(key, vector);
      if (memory.size > 500) memory.delete(memory.keys().next().value);
      if (!redis) return;
      try {
        await redis.set(key, JSON.stringify(vector), { ex: QUERY_CACHE_TTL_SECONDS });
      } catch {
        metrics.increment('embed_cache_errors');
      }
    },
  };
}

export const toVectorLiteral = (vector) => `[${vector.map((value) => Number(value).toFixed(6)).join(',')}]`;
