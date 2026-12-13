// Post-deploy production probe: runs the real user journey against a live URL over the network,
// checks every step's outcome, and reports client-observed p50/p95 per step.
//   npm run probe -- https://your-app.vercel.app
// It creates one document, exercises it, and deletes it again, leaving the demo data untouched.
const baseUrl = (process.argv[2] ?? process.env.PROBE_URL ?? '').replace(/\/$/, '');
if (!baseUrl) {
  console.error('Usage: npm run probe -- <base-url>');
  process.exit(1);
}
const SAVES = Number(process.env.PROBE_SAVES ?? 30);
const END_TO_END_BUDGET_MS = 2000;
const AUTOSAVE_DEBOUNCE_MS = 800;

const timings = new Map();
const failures = [];

function record(step, milliseconds) {
  if (!timings.has(step)) timings.set(step, []);
  timings.get(step).push(milliseconds);
}

function client() {
  let cookie = '';
  return async function call(step, method, path, { json, form, headers = {} } = {}) {
    const started = performance.now();
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        // Lets the release pipeline probe a protected candidate deployment before promotion.
        ...(process.env.PROBE_BYPASS_SECRET ? { 'x-vercel-protection-bypass': process.env.PROBE_BYPASS_SECRET } : {}),
        ...(method !== 'GET' ? { 'x-ajaia-client': '1' } : {}),
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: json ? JSON.stringify(json) : form,
    });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    const text = await response.text();
    record(step, performance.now() - started);
    let body;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body, headers: response.headers };
  };
}

function check(condition, message) {
  if (!condition) failures.push(message);
  return condition;
}

const alice = client();
const bob = client();
const carol = client();

const health = await alice('health', 'GET', '/api/health');
check(health.status === 200, `health returned ${health.status}`);

check((await alice('sign in', 'POST', '/api/session', { json: { email: 'alice@example.com' } })).status === 200, 'alice sign-in failed');
check((await bob('sign in', 'POST', '/api/session', { json: { email: 'bob@example.com' } })).status === 200, 'bob sign-in failed');
check((await carol('sign in', 'POST', '/api/session', { json: { email: 'carol@example.com' } })).status === 200, 'carol sign-in failed');

const created = await alice('create', 'POST', '/api/documents', { json: { title: `Probe ${new Date().toISOString()}` } });
check(created.status === 201, `create returned ${created.status}`);
const documentId = created.body?.document?.id;
let version = created.body?.document?.version;

if (documentId) {
  for (let index = 0; index < SAVES; index += 1) {
    const saved = await alice('save', 'PATCH', `/api/documents/${documentId}`, {
      json: { content: `<h2>Probe</h2><p><strong>save</strong> ${index}</p>`, baseVersion: version },
    });
    if (!check(saved.status === 200, `save ${index} returned ${saved.status}`)) break;
    version = saved.body.document.version;
  }

  const reopened = await alice('open', 'GET', `/api/documents/${documentId}`);
  check(reopened.body?.document?.content?.includes(`save</strong> ${SAVES - 1}`), 'reopened content does not match the last save');

  check((await carol('open (stranger)', 'GET', `/api/documents/${documentId}`)).status === 404, 'stranger could open a private document');
  check((await alice('share', 'PUT', `/api/documents/${documentId}/shares`, { json: { email: 'bob@example.com', role: 'viewer' } })).status === 200, 'share failed');
  check((await bob('open (viewer)', 'GET', `/api/documents/${documentId}`)).body?.document?.role === 'viewer', 'viewer did not get viewer role');
  const viewerWrite = await bob('save (viewer)', 'PATCH', `/api/documents/${documentId}`, { json: { content: '<p>x</p>', baseVersion: version } });
  check(viewerWrite.status === 403, `viewer write returned ${viewerWrite.status}`);
  const stale = await alice('save (stale)', 'PATCH', `/api/documents/${documentId}`, { json: { content: '<p>stale</p>', baseVersion: version - 1 } });
  check(stale.status === 409, `stale write returned ${stale.status}, expected 409`);

  const form = new FormData();
  form.append('file', new Blob(['# Imported by probe\n\n- one\n- **two**\n']), 'probe-import.md');
  const imported = await alice('import', 'POST', '/api/documents/import', { form });
  check(imported.status === 201 && imported.body.document.content.includes('<h1>Imported by probe</h1>'), `import returned ${imported.status}`);

  // Search over the live index: the imported doc must be findable by its words (index pipeline),
  // the stranger must not find it (permission-aware retrieval), and nonsense must return no evidence.
  let found = false;
  let searchMode = 'unknown';
  for (let attempt = 0; attempt < 8 && !found; attempt += 1) {
    const result = await alice('search', 'GET', '/api/search?q=' + encodeURIComponent('imported by probe'));
    searchMode = result.body?.mode ?? searchMode;
    found = result.status === 200 && result.body.results.some((hit) => hit.documentId === imported.body?.document?.id);
    if (!found) await new Promise((resolve) => setTimeout(resolve, 750));
  }
  check(found, 'imported document never became searchable');
  const strangerSearch = await carol('search (stranger)', 'GET', '/api/search?q=' + encodeURIComponent('imported by probe'));
  check(!strangerSearch.body?.results?.some((hit) => hit.documentId === imported.body?.document?.id), 'stranger found a private document via search');
  const nonsense = await alice('search', 'GET', '/api/search?q=' + encodeURIComponent('zxqv quokka nebula'));
  check(nonsense.body?.evidence === 'none', 'nonsense query did not return "no evidence"');
  console.log(`search mode: ${searchMode}`);

  check((await alice('delete', 'DELETE', `/api/documents/${documentId}`)).status === 204, 'cleanup delete failed');
  if (imported.body?.document?.id) await alice('delete', 'DELETE', `/api/documents/${imported.body.document.id}`);
}

const percentile = (values, fraction) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)];
};

console.log(`Probe of ${baseUrl}\n`);
console.log('step'.padEnd(18), 'n'.padStart(4), 'p50 ms'.padStart(9), 'p95 ms'.padStart(9));
for (const [step, values] of timings) {
  console.log(step.padEnd(18), `${values.length}`.padStart(4), percentile(values, 0.5).toFixed(0).padStart(9), percentile(values, 0.95).toFixed(0).padStart(9));
}

const saveP95 = timings.has('save') ? percentile(timings.get('save'), 0.95) : Infinity;
const endToEnd = AUTOSAVE_DEBOUNCE_MS + saveP95;
console.log(`\nkeystroke -> "Saved" p95 ≈ ${AUTOSAVE_DEBOUNCE_MS} ms debounce + ${saveP95.toFixed(0)} ms save = ${endToEnd.toFixed(0)} ms (budget ${END_TO_END_BUDGET_MS} ms)`);
check(endToEnd <= END_TO_END_BUDGET_MS, `end-to-end save p95 ${endToEnd.toFixed(0)} ms exceeds ${END_TO_END_BUDGET_MS} ms`);

if (failures.length > 0) {
  console.error(`\nPROBE FAILED:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log('\nPROBE PASSED: all functional checks green and within the latency budget.');
