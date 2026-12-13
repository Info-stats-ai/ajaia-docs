import { randomUUID } from 'node:crypto';

// Every read of a document goes through this query: access is decided inside the database join,
// so a document the caller cannot see is never loaded in the first place.
const ACCESSIBLE_DOCUMENT_SQL = `
  SELECT d.id, d.title, d.content, d.version, d.created_at, d.updated_at,
         d.owner_id, owner.name AS owner_name, owner.email AS owner_email,
         editor.name AS updated_by_name,
         CASE WHEN d.owner_id = $1::int THEN 'owner' ELSE s.role END AS role
  FROM documents d
  JOIN users owner ON owner.id = d.owner_id
  LEFT JOIN users editor ON editor.id = d.updated_by
  LEFT JOIN document_shares s ON s.document_id = d.id AND s.user_id = $1::int
  WHERE d.id = $2::uuid AND (d.owner_id = $1::int OR s.user_id IS NOT NULL)
`;

const OWNED_SQL = `
  SELECT d.id, d.title, d.version, d.created_at, d.updated_at, d.owner_id,
         u.name AS owner_name, u.email AS owner_email, editor.name AS updated_by_name, 'owner' AS role,
         (SELECT COUNT(*)::int FROM document_shares s WHERE s.document_id = d.id) AS share_count
  FROM documents d
  JOIN users u ON u.id = d.owner_id
  LEFT JOIN users editor ON editor.id = d.updated_by
  WHERE d.owner_id = $1
  ORDER BY d.updated_at DESC
`;

const SHARED_WITH_ME_SQL = `
  SELECT d.id, d.title, d.version, d.created_at, d.updated_at, d.owner_id,
         u.name AS owner_name, u.email AS owner_email, editor.name AS updated_by_name, s.role AS role
  FROM document_shares s
  JOIN documents d ON d.id = s.document_id
  JOIN users u ON u.id = d.owner_id
  LEFT JOIN users editor ON editor.id = d.updated_by
  WHERE s.user_id = $1
  ORDER BY d.updated_at DESC
`;

// One atomic statement: authorize (owner or editor), check the version, skip no-op writes,
// bump the version, and audit a rename. `d.version = $3` is repeated in the UPDATE itself so a
// concurrent writer that commits first makes this one match zero rows instead of overwriting.
const UPDATE_SQL = `
  WITH target AS (
    SELECT d.id, d.title AS old_title
    FROM documents d
    LEFT JOIN document_shares s ON s.document_id = d.id AND s.user_id = $1::int
    WHERE d.id = $2::uuid AND d.version = $3::int AND (d.owner_id = $1::int OR s.role = 'editor')
  ), updated AS (
    UPDATE documents d
    SET title = COALESCE($4::text, d.title), content = COALESCE($5::text, d.content),
        version = d.version + 1, updated_at = now(), updated_by = $1::int
    FROM target
    WHERE d.id = target.id AND d.version = $3::int
      AND (COALESCE($4::text, d.title) IS DISTINCT FROM d.title OR COALESCE($5::text, d.content) IS DISTINCT FROM d.content)
    RETURNING d.id, d.title, target.old_title
  ), audited AS (
    INSERT INTO audit_events (actor_id, action, document_id, detail)
    SELECT $1::int, 'rename', id, title FROM updated WHERE title <> old_title
  )
  SELECT id FROM updated
`;

const CREATE_SQL = `
  WITH inserted AS (
    INSERT INTO documents (id, owner_id, title, content, updated_by) VALUES ($1::uuid, $2::int, $3::text, $4::text, $2::int) RETURNING id
  )
  INSERT INTO audit_events (actor_id, action, document_id, detail) SELECT $2::int, $5::text, id, $6::text FROM inserted
`;

const DELETE_SQL = `
  WITH deleted AS (DELETE FROM documents WHERE id = $2::uuid AND owner_id = $1::int RETURNING id, title)
  INSERT INTO audit_events (actor_id, action, document_id, detail)
  SELECT $1::int, 'delete', id, title FROM deleted RETURNING id
`;

const SHARE_SQL = `
  WITH previous AS (
    SELECT role FROM document_shares WHERE document_id = $1::uuid AND user_id = $2::int
  ), upserted AS (
    INSERT INTO document_shares (document_id, user_id, role)
    SELECT $1::uuid, $2::int, $3::text WHERE EXISTS (SELECT 1 FROM documents WHERE id = $1::uuid AND owner_id = $4::int)
    ON CONFLICT (document_id, user_id) DO UPDATE SET role = excluded.role WHERE document_shares.role <> excluded.role
    RETURNING role
  ), audited AS (
    INSERT INTO audit_events (actor_id, action, document_id, target_user_id, detail)
    SELECT $4::int, CASE WHEN EXISTS (SELECT 1 FROM previous) THEN 'change_role' ELSE 'share' END, $1::uuid, $2::int, role FROM upserted
  )
  SELECT (SELECT role FROM previous) AS previous_role, (SELECT COUNT(*)::int FROM upserted) AS changed
`;

const UNSHARE_SQL = `
  WITH deleted AS (
    DELETE FROM document_shares s USING documents d
    WHERE s.document_id = $1::uuid AND s.user_id = $2::int AND d.id = s.document_id AND d.owner_id = $3::int
    RETURNING s.user_id
  )
  INSERT INTO audit_events (actor_id, action, document_id, target_user_id)
  SELECT $3::int, 'revoke', $1::uuid, user_id FROM deleted RETURNING id
`;

const SHARES_SQL = `
  SELECT u.id, u.name, u.email, s.role, s.created_at
  FROM document_shares s JOIN users u ON u.id = s.user_id
  WHERE s.document_id = $1 ORDER BY u.name
`;

const ACTIVITY_SQL = `
  SELECT a.action, a.detail, a.created_at, actor.name AS actor_name, target.name AS target_name
  FROM audit_events a
  JOIN users actor ON actor.id = a.actor_id
  LEFT JOIN users target ON target.id = a.target_user_id
  WHERE a.document_id = $1 ORDER BY a.id DESC LIMIT 50
`;

const isoTime = (value) => (value instanceof Date ? value : new Date(value)).toISOString();

function toDocument(row, { includeContent = true } = {}) {
  const document = {
    id: row.id,
    title: row.title,
    version: Number(row.version),
    createdAt: isoTime(row.created_at),
    updatedAt: isoTime(row.updated_at),
    updatedBy: row.updated_by_name ?? null,
    owner: { id: row.owner_id, name: row.owner_name, email: row.owner_email },
    role: row.role,
  };
  if (includeContent) document.content = row.content;
  return document;
}

export function createDocumentStore(db) {
  const findRow = async (userId, documentId) => (await db.query(ACCESSIBLE_DOCUMENT_SQL, [userId, documentId]))[0] ?? null;

  return {
    async findAccessible(userId, documentId) {
      const row = await findRow(userId, documentId);
      return row ? toDocument(row) : null;
    },

    async listFor(userId) {
      const [owned, shared] = await Promise.all([db.query(OWNED_SQL, [userId]), db.query(SHARED_WITH_ME_SQL, [userId])]);
      return {
        owned: owned.map((row) => ({ ...toDocument(row, { includeContent: false }), shareCount: row.share_count })),
        shared: shared.map((row) => toDocument(row, { includeContent: false })),
      };
    },

    async create(userId, { title, content, action = 'create', detail = null }) {
      const id = randomUUID();
      await db.query(CREATE_SQL, [id, userId, title, content, action, detail]);
      return toDocument(await findRow(userId, id));
    },

    // Returns { outcome, document } where outcome is one of:
    //   saved      – a new version was written
    //   unchanged  – payload equals the stored state, nothing written
    //   replayed   – stale baseVersion but identical payload: a retry of a save that already landed
    //   conflict   – stale baseVersion with a different payload; the client must resolve it
    //   not_found / forbidden
    async update(userId, documentId, { title, content, baseVersion }) {
      const written = await db.query(UPDATE_SQL, [userId, documentId, baseVersion, title ?? null, content ?? null]);
      const row = await findRow(userId, documentId);
      if (written.length === 1) return { outcome: 'saved', document: toDocument(row) };

      if (!row) return { outcome: 'not_found' };
      if (row.role === 'viewer') return { outcome: 'forbidden' };
      const identical = (title ?? row.title) === row.title && (content ?? row.content) === row.content;
      if (Number(row.version) !== baseVersion) {
        return { outcome: identical ? 'replayed' : 'conflict', document: toDocument(row) };
      }
      return { outcome: 'unchanged', document: toDocument(row) };
    },

    async remove(userId, documentId) {
      const deleted = await db.query(DELETE_SQL, [userId, documentId]);
      if (deleted.length === 1) return 'deleted';
      const row = await findRow(userId, documentId);
      return row ? 'forbidden' : 'not_found';
    },

    async shares(documentId) {
      const rows = await db.query(SHARES_SQL, [documentId]);
      return rows.map((row) => ({ userId: row.id, name: row.name, email: row.email, role: row.role, sharedAt: isoTime(row.created_at) }));
    },

    async activity(documentId) {
      const rows = await db.query(ACTIVITY_SQL, [documentId]);
      return rows.map((row) => ({
        action: row.action,
        detail: row.detail,
        at: isoTime(row.created_at),
        actor: row.actor_name,
        target: row.target_name ?? null,
      }));
    },

    async share(actorId, documentId, targetUserId, role) {
      const [result] = await db.query(SHARE_SQL, [documentId, targetUserId, role, actorId]);
      if (result.changed === 0) return 'unchanged';
      return result.previous_role ? 'role_changed' : 'shared';
    },

    async unshare(actorId, documentId, targetUserId) {
      const deleted = await db.query(UNSHARE_SQL, [documentId, targetUserId, actorId]);
      return deleted.length === 1 ? 'revoked' : 'not_found';
    },
  };
}
