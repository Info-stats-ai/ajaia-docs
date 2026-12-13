import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestApp } from './helpers.js';

let harness;
let alice;
let bob;
let carol;

beforeAll(async () => {
  harness = await startTestApp();
  alice = await harness.signIn('alice@example.com');
  bob = await harness.signIn('bob@example.com');
  carol = await harness.signIn('carol@example.com');
});

afterAll(() => harness.close());

async function createDocument(client, title = 'Spec draft') {
  const response = await client.post('/api/documents').send({ title });
  expect(response.status).toBe(201);
  return response.body.document;
}

describe('authentication boundary', () => {
  it('rejects document access without a session', async () => {
    const response = await harness.anonymous.get('/api/documents');
    expect(response.status).toBe(401);
    expect(response.body.error.requestId).toBeTruthy();
  });

  it('rejects unknown and malformed sign-ins', async () => {
    const unknown = await harness.anonymous.post('/api/session').set('x-ajaia-client', '1').send({ email: 'mallory@example.com' });
    expect(unknown.status).toBe(404);
    const malformed = await harness.anonymous.post('/api/session').set('x-ajaia-client', '1').send({ email: 'not-an-email' });
    expect(malformed.status).toBe(400);
  });

  it('blocks writes that do not come from the app (CSRF guard)', async () => {
    const response = await harness.anonymous.post('/api/session').send({ email: 'alice@example.com' });
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('missing_client_header');
  });
});

describe('seeded demo data', () => {
  it('shows owned and shared documents separately', async () => {
    const response = await bob.get('/api/documents');
    expect(response.status).toBe(200);
    expect(response.body.owned.map((document) => document.title)).toContain('Q3 planning notes');
    const welcome = response.body.shared.find((document) => document.title === 'Welcome to Ajaia Docs');
    expect(welcome).toMatchObject({ role: 'editor', owner: { name: 'Alice Chen' } });
  });
});

describe('access matrix: owner / editor / viewer / stranger', () => {
  let document;

  beforeEach(async () => {
    document = await createDocument(alice);
    expect((await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'bob@example.com', role: 'viewer' })).status).toBe(200);
  });

  it('stranger cannot read, write, share or delete, and cannot tell the document exists', async () => {
    const missingId = '11111111-1111-4111-8111-111111111111';
    const read = await carol.get(`/api/documents/${document.id}`);
    const readMissing = await carol.get(`/api/documents/${missingId}`);
    expect(read.status).toBe(404);
    expect(read.body.error.message).toBe(readMissing.body.error.message);
    expect((await carol.patch(`/api/documents/${document.id}`).send({ content: '<p>x</p>', baseVersion: 1 })).status).toBe(404);
    expect((await carol.put(`/api/documents/${document.id}/shares`).send({ email: 'carol@example.com', role: 'editor' })).status).toBe(404);
    expect((await carol.delete(`/api/documents/${document.id}`)).status).toBe(404);
  });

  it('viewer can read but not write, share or delete', async () => {
    expect((await bob.get(`/api/documents/${document.id}`)).body.document.role).toBe('viewer');
    const write = await bob.patch(`/api/documents/${document.id}`).send({ content: '<p>edit</p>', baseVersion: 1 });
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe('read_only');
    expect((await bob.put(`/api/documents/${document.id}/shares`).send({ email: 'carol@example.com', role: 'editor' })).status).toBe(403);
    expect((await bob.delete(`/api/documents/${document.id}`)).status).toBe(403);
  });

  it('editor can write but cannot manage sharing or delete', async () => {
    await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'bob@example.com', role: 'editor' });
    const write = await bob.patch(`/api/documents/${document.id}`).send({ content: '<p>edited by Bob</p>', baseVersion: 1 });
    expect(write.status).toBe(200);
    expect(write.body.document).toMatchObject({ version: 2, updatedBy: 'Bob Martinez' });
    expect((await bob.get(`/api/documents/${document.id}/shares`)).status).toBe(403);
    expect((await bob.delete(`/api/documents/${document.id}`)).status).toBe(403);
  });

  it('revoking access takes effect immediately', async () => {
    const bobId = bob.user.id;
    expect((await alice.delete(`/api/documents/${document.id}/shares/${bobId}`)).status).toBe(200);
    expect((await bob.get(`/api/documents/${document.id}`)).status).toBe(404);
    const list = await bob.get('/api/documents');
    expect(list.body.shared.some((shared) => shared.id === document.id)).toBe(false);
  });

  it('owner deletes; everyone loses access', async () => {
    expect((await alice.delete(`/api/documents/${document.id}`)).status).toBe(204);
    expect((await alice.get(`/api/documents/${document.id}`)).status).toBe(404);
    expect((await bob.get(`/api/documents/${document.id}`)).status).toBe(404);
  });
});

describe('sharing rules and audit trail', () => {
  it('re-sharing changes the role instead of duplicating, and every change is audited', async () => {
    const document = await createDocument(alice, 'Client SOW');
    const first = await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'Carol@Example.com ', role: 'viewer' });
    expect(first.body.outcome).toBe('shared');
    const same = await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'carol@example.com', role: 'viewer' });
    expect(same.body.outcome).toBe('unchanged');
    const upgraded = await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'carol@example.com', role: 'editor' });
    expect(upgraded.body.outcome).toBe('role_changed');
    expect(upgraded.body.shares).toEqual([expect.objectContaining({ email: 'carol@example.com', role: 'editor' })]);

    await alice.patch(`/api/documents/${document.id}`).send({ title: 'Client SOW v2', baseVersion: 1 });
    await alice.delete(`/api/documents/${document.id}/shares/${carol.user.id}`);
    const { body } = await alice.get(`/api/documents/${document.id}/shares`);
    expect(body.activity.map((event) => event.action)).toEqual(['revoke', 'rename', 'change_role', 'share', 'create']);
    expect(body.shares).toEqual([]);
  });

  it('rejects sharing with yourself, unknown users and invalid roles', async () => {
    const document = await createDocument(alice);
    const self = await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'alice@example.com', role: 'editor' });
    expect(self.body.error.code).toBe('share_with_self');
    const unknown = await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'nobody@example.com', role: 'editor' });
    expect(unknown.status).toBe(404);
    const role = await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'bob@example.com', role: 'owner' });
    expect(role.body.error.code).toBe('invalid_role');
  });
});

describe('saving: versions, conflicts and retries', () => {
  it('saves content and title, then reopens them intact', async () => {
    const document = await createDocument(alice);
    const html = '<h2>Goals</h2><p><strong>Bold</strong> <em>italic</em> <u>underline</u></p><ol><li><p>One</p></li></ol>';
    const saved = await alice.patch(`/api/documents/${document.id}`).send({ title: 'Renamed', content: html, baseVersion: 1 });
    expect(saved.body.outcome).toBe('saved');
    const reopened = await alice.get(`/api/documents/${document.id}`);
    expect(reopened.body.document).toMatchObject({ title: 'Renamed', content: html, version: 2 });
  });

  it('refuses a stale write and returns the current copy (no silent overwrite)', async () => {
    const document = await createDocument(alice);
    await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'bob@example.com', role: 'editor' });
    await alice.patch(`/api/documents/${document.id}`).send({ content: '<p>Alice wins the race</p>', baseVersion: 1 });
    const stale = await bob.patch(`/api/documents/${document.id}`).send({ content: '<p>Bob was editing v1</p>', baseVersion: 1 });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('version_conflict');
    expect(stale.body.document).toMatchObject({ version: 2, content: '<p>Alice wins the race</p>' });
  });

  it('treats a retried save whose response was lost as success, not a conflict', async () => {
    const document = await createDocument(alice);
    const payload = { content: '<p>sent twice</p>', baseVersion: 1 };
    expect((await alice.patch(`/api/documents/${document.id}`).send(payload)).body.outcome).toBe('saved');
    const retry = await alice.patch(`/api/documents/${document.id}`).set('x-retry-attempt', '1').send(payload);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ outcome: 'replayed', document: { version: 2 } });
  });

  it('does not write when nothing changed', async () => {
    const document = await createDocument(alice);
    const response = await alice.patch(`/api/documents/${document.id}`).send({ title: document.title, baseVersion: 1 });
    expect(response.body).toMatchObject({ outcome: 'unchanged', document: { version: 1 } });
  });

  it('only one of two concurrent writers on the same version wins', async () => {
    const document = await createDocument(alice);
    await alice.put(`/api/documents/${document.id}/shares`).send({ email: 'bob@example.com', role: 'editor' });
    const [first, second] = await Promise.all([
      alice.patch(`/api/documents/${document.id}`).send({ content: '<p>A</p>', baseVersion: 1 }),
      bob.patch(`/api/documents/${document.id}`).send({ content: '<p>B</p>', baseVersion: 1 }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect((await alice.get(`/api/documents/${document.id}`)).body.document.version).toBe(2);
  });

  it('requires baseVersion', async () => {
    const document = await createDocument(alice);
    const response = await alice.patch(`/api/documents/${document.id}`).send({ content: '<p>x</p>' });
    expect(response.body.error.code).toBe('missing_base_version');
  });
});

describe('adversarial input', () => {
  it('strips scripts, event handlers and javascript: links but keeps formatting', async () => {
    const document = await createDocument(alice);
    const hostile =
      '<h1 onclick="steal()">Title</h1><script>alert(1)</script><img src=x onerror=alert(1)><p><strong>ok</strong> <a href="javascript:alert(1)">bad</a> <a href="https://ajaia.ai">good</a></p>';
    const saved = await alice.patch(`/api/documents/${document.id}`).send({ content: hostile, baseVersion: 1 });
    const content = saved.body.document.content;
    expect(content).not.toMatch(/script|onerror|onclick|javascript:|<img/i);
    expect(content).toContain('<h1>Title</h1>');
    expect(content).toContain('<strong>ok</strong>');
    expect(content).toContain('href="https://ajaia.ai"');
  });

  it('rejects oversized content and titles with clear errors', async () => {
    const document = await createDocument(alice);
    const huge = await alice.patch(`/api/documents/${document.id}`).send({ content: `<p>${'a'.repeat(1_100_000)}</p>`, baseVersion: 1 });
    expect(huge.status).toBe(413);
    const longTitle = await alice.patch(`/api/documents/${document.id}`).send({ title: 'x'.repeat(10_000), baseVersion: 1 });
    expect(longTitle.body.error.code).toBe('invalid_title');
    const blank = await alice.patch(`/api/documents/${document.id}`).send({ title: '   ', baseVersion: 1 });
    expect(blank.body.error.code).toBe('invalid_title');
  });

  it('returns 404, not a server error, for malformed document IDs', async () => {
    expect((await alice.get("/api/documents/1' OR '1'='1")).status).toBe(404);
    expect((await alice.patch('/api/documents/not-a-uuid').send({ content: '<p>x</p>', baseVersion: 1 })).status).toBe(404);
  });

  it('rejects malformed JSON', async () => {
    const response = await alice.post('/api/documents').set('content-type', 'application/json').send('{"title":');
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('invalid_json');
  });
});

describe('file import', () => {
  it('turns a markdown file into an owned, editable document', async () => {
    const response = await alice
      .post('/api/documents/import')
      .attach('file', Buffer.from('# Kickoff\n\n- **Owner**: Alice\n- Date: Monday\n'), 'kickoff-notes.md');
    expect(response.status).toBe(201);
    expect(response.body.document).toMatchObject({ title: 'kickoff-notes', role: 'owner' });
    expect(response.body.document.content).toContain('<h1>Kickoff</h1>');
    const activity = await alice.get(`/api/documents/${response.body.document.id}/shares`);
    expect(activity.body.activity[0]).toMatchObject({ action: 'import', detail: 'kickoff-notes.md' });
  });

  it('rejects unsupported, spoofed, empty and oversized files without creating a document', async () => {
    const before = (await alice.get('/api/documents')).body.owned.length;
    const pdf = await alice.post('/api/documents/import').attach('file', Buffer.from('%PDF-1.7'), 'report.pdf');
    expect(pdf.body.error.code).toBe('unsupported_type');
    const spoofed = await alice.post('/api/documents/import').attach('file', Buffer.from('plain text pretending'), 'fake.docx');
    expect(spoofed.body.error.code).toBe('type_mismatch');
    const empty = await alice.post('/api/documents/import').attach('file', Buffer.from('   \n\n  '), 'blank.txt');
    expect(empty.body.error.code).toBe('no_text');
    const tooBig = await alice.post('/api/documents/import').attach('file', Buffer.alloc(4_100_000, 97), 'big.txt');
    expect(tooBig.status).toBe(413);
    expect((await alice.get('/api/documents')).body.owned.length).toBe(before);
  });
});

describe('operability', () => {
  it('exposes health and metrics, and tags responses for tracing', async () => {
    const health = await harness.anonymous.get('/api/health');
    expect(health.body).toMatchObject({ status: 'ok', rateLimit: 'memory' });
    expect(health.headers['x-request-id']).toBeTruthy();
    expect(health.headers['server-timing']).toMatch(/^app;dur=/);
    const metrics = await harness.anonymous.get('/api/metrics');
    expect(metrics.body.routes['PATCH /api/documents/:id'].latencyMs.p95).toBeGreaterThan(0);
    expect(metrics.body.counters.save_conflict).toBeGreaterThan(0);
    expect(metrics.body.counters.save_replayed).toBeGreaterThan(0);
  });

  it('rate-limits writes per user with a clear message', async () => {
    const limited = await startTestApp({ rateLimits: { writesPerMinutePerUser: 2, importsPerMinutePerUser: 1, signInsPerMinutePerIp: 100 } });
    const dana = await limited.signIn('alice@example.com');
    await dana.post('/api/documents').send({});
    await dana.post('/api/documents').send({});
    const third = await dana.post('/api/documents').send({});
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('rate_limited');
    await limited.close();
  });
});
