import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SEED_USERS } from './config.js';
import { EMBEDDING_DIMENSIONS } from './embeddings.js';

// Versioned migrations. Each runs once, in order, inside one transaction holding an advisory lock
// (so two deploys can't migrate concurrently), and is recorded in schema_migrations with a
// checksum. Editing a migration that already ran is refused: add a new one instead.
// The statements are written idempotently so databases created before versioning adopt cleanly.
export const MIGRATIONS = [
  {
    id: '001_core_documents_sharing_audit',
    statements: [
  `CREATE TABLE IF NOT EXISTS users (
     id SERIAL PRIMARY KEY,
     email TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS documents (
     id UUID PRIMARY KEY,
     owner_id INTEGER NOT NULL REFERENCES users(id),
     title TEXT NOT NULL,
     content TEXT NOT NULL DEFAULT '',
     version INTEGER NOT NULL DEFAULT 1,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_by INTEGER REFERENCES users(id)
   )`,
  'CREATE INDEX IF NOT EXISTS documents_owner ON documents(owner_id)',
  `CREATE TABLE IF NOT EXISTS document_shares (
     document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL REFERENCES users(id),
     role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (document_id, user_id)
   )`,
  'CREATE INDEX IF NOT EXISTS document_shares_user ON document_shares(user_id)',
  `CREATE TABLE IF NOT EXISTS audit_events (
     id BIGSERIAL PRIMARY KEY,
     actor_id INTEGER NOT NULL REFERENCES users(id),
     action TEXT NOT NULL,
     document_id UUID NOT NULL,
     target_user_id INTEGER REFERENCES users(id),
     detail TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  'CREATE INDEX IF NOT EXISTS audit_events_document ON audit_events(document_id, id)',
    ],
  },
  {
    id: '002_search_chunks_pgvector',
    statements: [
      'CREATE EXTENSION IF NOT EXISTS vector',
  // indexed_version < version means the search index is stale for that document.
  'ALTER TABLE documents ADD COLUMN IF NOT EXISTS indexed_version INTEGER NOT NULL DEFAULT 0',
  // No ANN (HNSW) index on purpose: search filters to the caller's accessible documents first and
  // then ranks exactly, which keeps recall at 100% after access filtering. ARCHITECTURE.md covers
  // when to add HNSW with iterative scans.
  `CREATE TABLE IF NOT EXISTS document_chunks (
     id BIGSERIAL PRIMARY KEY,
     document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
     chunk_index INTEGER NOT NULL,
     content_version INTEGER NOT NULL,
     text TEXT NOT NULL,
     embedding vector(${EMBEDDING_DIMENSIONS})
   )`,
  'CREATE INDEX IF NOT EXISTS document_chunks_document ON document_chunks(document_id)',
  "CREATE INDEX IF NOT EXISTS document_chunks_text ON document_chunks USING GIN (to_tsvector('english', text))",
    ],
  },
];

// Fixed IDs make seeding idempotent: re-running a migration never duplicates the demo documents.
const WELCOME_ID = '00000000-0000-4000-8000-000000000001';
const PLANNING_ID = '00000000-0000-4000-8000-000000000002';

const WELCOME_HTML =
  '<h1>Welcome to Ajaia Docs</h1><p>This document is owned by <strong>Alice</strong> and shared with <strong>Bob</strong> as an <em>editor</em>.</p><h2>Try this</h2><ul><li><p>Format text with <strong>bold</strong>, <em>italic</em> and <u>underline</u></p></li><li><p>Use headings and lists from the toolbar</p></li><li><p>Open <strong>Share</strong> to give Carol access</p></li></ul>';
const PLANNING_HTML =
  '<h2>Q3 planning notes</h2><p>Bob owns this one. Alice can <strong>view</strong> it but not edit it.</p><ol><li><p>Ship the editor</p></li><li><p>Collect feedback</p></li></ol>';

function seedStatements() {
  const userId = (email) => ({ text: `(SELECT id FROM users WHERE email = '${email}')` });
  return [
    ...SEED_USERS.map((user) => ({
      text: 'INSERT INTO users (email, name) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING',
      params: [user.email, user.name],
    })),
    {
      text: `INSERT INTO documents (id, owner_id, title, content, updated_by)
             VALUES ($1, ${userId('alice@example.com').text}, $2, $3, ${userId('alice@example.com').text})
             ON CONFLICT (id) DO NOTHING`,
      params: [WELCOME_ID, 'Welcome to Ajaia Docs', WELCOME_HTML],
    },
    {
      text: `INSERT INTO documents (id, owner_id, title, content, updated_by)
             VALUES ($1, ${userId('bob@example.com').text}, $2, $3, ${userId('bob@example.com').text})
             ON CONFLICT (id) DO NOTHING`,
      params: [PLANNING_ID, 'Q3 planning notes', PLANNING_HTML],
    },
    {
      text: `INSERT INTO document_shares (document_id, user_id, role)
             VALUES ($1, ${userId('bob@example.com').text}, 'editor') ON CONFLICT DO NOTHING`,
      params: [WELCOME_ID],
    },
    {
      text: `INSERT INTO document_shares (document_id, user_id, role)
             VALUES ($1, ${userId('alice@example.com').text}, 'viewer') ON CONFLICT DO NOTHING`,
      params: [PLANNING_ID],
    },
    seedHistory(WELCOME_ID, 'alice@example.com', 'bob@example.com', 'editor'),
    seedHistory(PLANNING_ID, 'bob@example.com', 'alice@example.com', 'viewer'),
  ];
}

// Gives the demo documents the same audit trail real ones get; guarded so it is written only once.
function seedHistory(documentId, ownerEmail, sharedWithEmail, role) {
  return {
    text: `INSERT INTO audit_events (actor_id, action, document_id, target_user_id, detail)
           SELECT owner.id, entry.action, $1::uuid, CASE WHEN entry.action = 'share' THEN target.id END, entry.detail
           FROM (VALUES (1, 'create', NULL::text), (2, 'share', $4::text)) AS entry(position, action, detail)
           CROSS JOIN (SELECT id FROM users WHERE email = $2) AS owner
           CROSS JOIN (SELECT id FROM users WHERE email = $3) AS target
           WHERE NOT EXISTS (SELECT 1 FROM audit_events WHERE document_id = $1::uuid)
           ORDER BY entry.position`,
    params: [documentId, ownerEmail, sharedWithEmail, role],
  };
}

// The app talks to one tiny interface so the same SQL runs on PGlite (local dev, tests) and Neon (Vercel):
//   query(text, params) -> rows
//   batch([{ text, params }]) -> runs all statements atomically
async function pgliteDatabase(dataDir) {
  const { PGlite } = await import('@electric-sql/pglite');
  const { vector } = await import('@electric-sql/pglite-pgvector');
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const pg = new PGlite({ ...(dataDir ? { dataDir } : {}), extensions: { vector } });
  return {
    kind: 'pglite',
    async query(text, params = []) {
      return (await pg.query(text, params)).rows;
    },
    async batch(statements) {
      await pg.transaction(async (transaction) => {
        for (const statement of statements) await transaction.query(statement.text, statement.params ?? []);
      });
    },
    close: () => pg.close(),
  };
}

// Neon's HTTP driver: each query is one HTTPS round trip with no connection to hold open,
// which suits short-lived serverless functions. That is why every write in documents.js is a
// single statement rather than an interactive transaction.
async function neonDatabase(url) {
  const { neon } = await import('@neondatabase/serverless');
  const sql = neon(url);
  return {
    kind: 'neon',
    query: (text, params = []) => sql.query(text, params),
    async batch(statements) {
      await sql.transaction(statements.map((statement) => sql.query(statement.text, statement.params ?? [])));
    },
    close: async () => {},
  };
}

const MIGRATION_LOCK_ID = 7_242_001;

export const migrationChecksum = (migration) => createHash('sha256').update(migration.statements.join('\n;\n')).digest('hex');

export async function migrate(db, { migrations = MIGRATIONS } = {}) {
  await db.batch([
    {
      text: `CREATE TABLE IF NOT EXISTS schema_migrations (
               id TEXT PRIMARY KEY,
               checksum TEXT NOT NULL,
               applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
             )`,
    },
  ]);
  const applied = new Map((await db.query('SELECT id, checksum FROM schema_migrations')).map((row) => [row.id, row.checksum]));

  for (const migration of migrations) {
    const checksum = migrationChecksum(migration);
    if (applied.has(migration.id)) {
      if (applied.get(migration.id) !== checksum) {
        throw new Error(`Migration ${migration.id} was modified after it was applied (schema drift). Add a new migration instead.`);
      }
      continue;
    }
    await db.batch([
      { text: 'SELECT pg_advisory_xact_lock($1)', params: [MIGRATION_LOCK_ID] },
      ...migration.statements.map((text) => ({ text })),
      // ON CONFLICT: a concurrent runner that got the lock first already recorded it.
      { text: 'INSERT INTO schema_migrations (id, checksum) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', params: [migration.id, checksum] },
    ]);
  }
  await db.batch(seedStatements());
}

export async function openDatabase({ url, dataDir, runMigrations = true } = {}) {
  const db = url ? await neonDatabase(url) : await pgliteDatabase(dataDir);
  if (runMigrations) await migrate(db);
  return db;
}

export const SEEDED_DOCUMENT_IDS = { welcome: WELCOME_ID, planning: PLANNING_ID };
