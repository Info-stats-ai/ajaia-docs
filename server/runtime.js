import { createHash, randomBytes } from 'node:crypto';
import { createApp } from './app.js';
import { openDatabase } from './db.js';
import { createLogger } from './observability.js';
import { createEmbedder } from './embeddings.js';

// Shared by the local server (server/index.js) and the Vercel function (api/index.js) so both
// boot the same way from environment variables.
export async function createRuntime({ env = process.env, staticDir, runMigrations } = {}) {
  const logger = createLogger();
  const production = env.NODE_ENV === 'production' || Boolean(env.VERCEL);
  const databaseUrl = env.DATABASE_URL || env.POSTGRES_URL || undefined;

  if (production && !databaseUrl) {
    throw new Error('DATABASE_URL must be set in production (add Neon Postgres to the Vercel project)');
  }

  // Without an explicit SESSION_SECRET, derive a stable one from the database URL (which already
  // holds a secret password), so a fresh deployment works without an extra setup step.
  let sessionSecret = env.SESSION_SECRET;
  if (!sessionSecret && databaseUrl) {
    sessionSecret = createHash('sha256').update(`ajaia-session:${databaseUrl}`).digest('hex');
  }
  if (!sessionSecret && !production) {
    // Local development only: a fixed secret keeps you signed in across restarts.
    sessionSecret = 'ajaia-local-development-only';
  }
  if (!sessionSecret) {
    sessionSecret = randomBytes(32).toString('hex');
    logger.warn({ message: 'No SESSION_SECRET or DATABASE_URL; sessions reset when the server restarts' });
  }

  const db = await openDatabase({
    url: databaseUrl,
    dataDir: databaseUrl ? undefined : env.PGLITE_DIR || './data/pglite',
    // On Vercel, migrations run once during the build (scripts/migrate.js), never on a cold start.
    runMigrations: runMigrations ?? !databaseUrl,
  });
  const redisUrl = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const redisToken = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  let redis = null;
  if (redisUrl && redisToken) {
    const { Redis } = await import('@upstash/redis');
    redis = new Redis({ url: redisUrl, token: redisToken, retry: { retries: 1, backoff: () => 50 } });
  }

  // On Vercel, work scheduled after the response (search indexing) must be registered with
  // waitUntil or the function may be frozen before it finishes.
  let runInBackground = (promise) => promise;
  if (env.VERCEL) {
    const { waitUntil } = await import('@vercel/functions');
    runInBackground = (promise) => {
      waitUntil(promise);
      return promise;
    };
  }

  const metricsForEmbedder = { increment: () => {} };
  const embedder = createEmbedder({ env, metrics: metricsForEmbedder });
  const app = createApp({ db, sessionSecret, production, logger, staticDir, redis, embedder, runInBackground });
  // The embedder reports token usage into the app's metrics once they exist.
  metricsForEmbedder.increment = (...args) => app.locals.metrics.increment(...args);
  logger.info({ message: 'runtime ready', database: db.kind, rateLimit: redis ? 'redis' : 'memory', embeddings: embedder?.name ?? 'off' });
  return { app, db, logger, production };
}
