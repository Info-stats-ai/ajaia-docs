// Pre-release latency gate: drives each budgeted route in-process and fails (exit 1) if the
// server-side p95 exceeds its budget in server/config.js. Network time is excluded on purpose;
// scripts/probe.js measures the real end-to-end path against a deployed URL.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LATENCY_BUDGETS_MS } from '../server/config.js';
import { startTestApp } from '../tests/helpers.js';

const ITERATIONS = Number(process.env.GATE_ITERATIONS ?? 300);
const harness = await startTestApp();
const alice = await harness.signIn('alice@example.com');

// A realistic ~40 KB document so the save path pays for sanitizing a real payload.
const paragraph = '<p>Discovery notes with <strong>bold</strong>, <em>italic</em> and <u>underline</u> text. </p>';
const bigContent = `<h1>Engagement plan</h1>${paragraph.repeat(400)}<ul>${'<li><p>Action item</p></li>'.repeat(50)}</ul>`;

const created = await alice.post('/api/documents').send({ title: 'Latency gate' });
const documentId = created.body.document.id;
let version = created.body.document.version;

for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
  const saved = await alice.patch(`/api/documents/${documentId}`).send({ content: `${bigContent}<p>${iteration}</p>`, baseVersion: version });
  if (saved.status !== 200) throw new Error(`save failed: ${saved.status} ${JSON.stringify(saved.body)}`);
  version = saved.body.document.version;
  await alice.get(`/api/documents/${documentId}`);
  await alice.get('/api/documents');
}

const docx = readFileSync(join(import.meta.dirname, '..', 'tests', 'fixtures', 'discovery-summary.docx'));
for (let iteration = 0; iteration < Math.min(ITERATIONS, 50); iteration += 1) {
  const imported = await alice.post('/api/documents/import').attach('file', docx, 'discovery-summary.docx');
  if (imported.status !== 201) throw new Error(`import failed: ${imported.status}`);
}

await harness.drain();
const queries = ['engagement plan action item', 'discovery notes underline', 'nothing matches this quokka'];
for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
  const searched = await alice.get(`/api/search?q=${encodeURIComponent(queries[iteration % queries.length])}`);
  if (searched.status !== 200) throw new Error(`search failed: ${searched.status}`);
}

const metrics = harness.app.locals.metrics;
let failed = false;
console.log('route'.padEnd(32), 'p50'.padStart(8), 'p95'.padStart(8), 'budget'.padStart(8), ' result');
for (const [route, budget] of Object.entries(LATENCY_BUDGETS_MS)) {
  const latency = metrics.latency(route);
  const pass = latency !== null && latency.p95 <= budget;
  failed ||= !pass;
  console.log(route.padEnd(32), `${latency?.p50}`.padStart(8), `${latency?.p95}`.padStart(8), `${budget}`.padStart(8), pass ? ' PASS' : ' FAIL');
}
await harness.close();

if (failed) {
  console.error('\nLatency gate failed: a route exceeded its p95 budget (see PRODUCTION.md).');
  process.exit(1);
}
console.log(`\nLatency gate passed (${ITERATIONS} iterations, server-side ms).`);
