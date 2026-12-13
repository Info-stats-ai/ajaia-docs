import { openDatabase } from '../server/db.js';
import { createEmbedder } from '../server/embeddings.js';
import { createSearch } from '../server/search.js';
import { createLogger, createMetrics } from '../server/observability.js';

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
if (!url) {
  console.error('DATABASE_URL is not set. On Vercel, add Neon Postgres from the Storage tab, then redeploy.');
  process.exit(1);
}

const started = Date.now();
const db = await openDatabase({ url, runMigrations: true });

// Index any document whose search index is stale. Embeddings may be unavailable during the build;
// chunks are then stored without vectors and the first search repairs them.
const metrics = createMetrics();
const search = createSearch({
  db,
  embedder: createEmbedder({ env: process.env, metrics }),
  queryCache: { get: async () => null, set: async () => {} },
  metrics,
  logger: createLogger({ silent: true }),
  runInBackground: (promise) => promise,
});
const stale = await db.query('SELECT id FROM documents WHERE indexed_version < version');
for (const row of stale) await search.indexDocument(row.id);

await db.close();
console.log(`Migrations, seed and search index (${stale.length} documents) applied in ${Date.now() - started} ms`);
