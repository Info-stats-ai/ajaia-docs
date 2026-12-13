import { describe, expect, it } from 'vitest';
import { MIGRATIONS, migrate, migrationChecksum, openDatabase } from '../server/db.js';

describe('versioned migrations', () => {
  it('applies each migration once and records its checksum', async () => {
    const db = await openDatabase({});
    await migrate(db);
    await migrate(db);
    const rows = await db.query('SELECT id, checksum FROM schema_migrations ORDER BY id');
    expect(rows).toEqual(MIGRATIONS.map((migration) => ({ id: migration.id, checksum: migrationChecksum(migration) })));
    const [{ count }] = await db.query('SELECT COUNT(*)::int AS count FROM users');
    expect(count).toBe(3);
    await db.close();
  });

  it('refuses to run when an applied migration was edited (schema drift)', async () => {
    const db = await openDatabase({});
    const tampered = MIGRATIONS.map((migration, index) =>
      index === 0 ? { ...migration, statements: [...migration.statements, 'SELECT 1'] } : migration,
    );
    await expect(migrate(db, { migrations: tampered })).rejects.toThrow(/modified after it was applied/);
    await db.close();
  });

  it('applies a new migration on top of an existing database', async () => {
    const db = await openDatabase({});
    const next = [...MIGRATIONS, { id: '999_test_column', statements: ['ALTER TABLE documents ADD COLUMN IF NOT EXISTS test_flag BOOLEAN'] }];
    await migrate(db, { migrations: next });
    const columns = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'documents' AND column_name = 'test_flag'");
    expect(columns).toHaveLength(1);
    expect((await db.query('SELECT id FROM schema_migrations')).map((row) => row.id)).toContain('999_test_column');
    await db.close();
  });
});
