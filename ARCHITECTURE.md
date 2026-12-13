# Architecture note

## The problem I designed for

Ajaia is an AI consulting and implementation firm whose clients are in healthcare, government, education and finance. For a team like that, an internal document tool fails in three expensive ways:

1. **Work gets lost.** Two people overwrite each other, or a save quietly fails on bad Wi-Fi.
2. **Access leaks.** A client-A document becomes visible to the client-B team, and nobody can say who granted it.
3. **Files stay scattered.** The real drafts live as `.docx` attachments.

So I put the depth into **never losing work**, **access control you can audit**, and **getting existing files in**. Formatting got a solid but ordinary toolbar.

The numbers behind each decision (latency budgets, cost drivers, failure classes and their fallbacks, evaluation gates) are in [`PRODUCTION.md`](PRODUCTION.md). I wrote that before choosing components.

## Shape of the system

```
Browser (React + TipTap)
  └─ documentSync.js  debounce → one save in flight → retry w/ backoff → circuit breaker
                      → local draft (localStorage) → conflict prompt
        │  HTTPS, JSON, signed HttpOnly cookie
        ▼
Vercel: static UI (CDN)  +  one serverless function (Express app, api/index.js)
        │  auth → validate/sanitize → single SQL statement (authorization inside the query)
        ▼
Neon Postgres (prod) / PGlite embedded Postgres (local + tests), both with pgvector
  users · documents(version, indexed_version) · document_shares(role) · audit_events
  document_chunks(text, embedding vector(512), content_version)
Upstash Redis: shared rate limits + query-embedding cache (optional; memory fallback)
Vercel AI Gateway: text-embedding-3-small (optional; keyword-only fallback, circuit breaker)
```

## Decisions, alternatives, and what each one costs

| Decision | Instead of | Why | What I gave up |
|---|---|---|---|
| **Optimistic versioning** of the whole document. Every save carries `baseVersion`; a stale one gets a 409 and the user chooses *Load theirs / Keep mine*. | Real-time CRDT co-editing (Yjs) | It solves the actual failure (silent overwrites) in a few hours, with a server that stays stateless and serverless-friendly. A CRDT needs a stateful WebSocket tier. | Two people can't type in the same doc at the same moment and merge automatically. The conflict is surfaced, not merged. |
| **Authorization inside the SQL query.** Every read joins on owner/share rows; every write's `WHERE` clause includes the permission. | Load the row, then check permissions in code | A document you can't access is never loaded, so a forgotten `if` can't leak it. It's also the property a future "ask your docs" AI feature needs: retrieval that is permission-aware by construction. | The SQL is denser to read. I compensated with a full access-matrix test suite. |
| **Every write is one atomic SQL statement** (CTEs for update + audit, share + audit, delete + audit). | Interactive transactions | Neon's HTTP driver does one round trip per query and holds no connection, ideal for serverless. Single statements keep that, and stay correct under races: the version check is inside the `UPDATE`, and the test for two concurrent writers proves only one wins. | More complex queries. |
| **Postgres everywhere**: Neon in production, PGlite (Postgres compiled to WASM) locally and in tests. | SQLite file / JSON store | Vercel's filesystem is wiped between invocations, so file storage would silently lose data. PGlite means reviewers need zero setup, and the tests run the exact SQL production runs. | A Neon account for production; cold starts after Neon's free tier sleeps. |
| **Sanitized HTML** as the stored format, with an allowlist that matches the editor. | ProseMirror JSON | Imports (Word → HTML, Markdown → HTML) and the editor share one format, and the stored document is readable and exportable. | Schema changes need care. The allowlist is the contract, and the golden-file tests pin it. |
| **Import = new document**, converted server-side, validated by extension *and* content sniffing. | Attachments | It turns scattered files into editable, shareable, audited documents, which attacks the "drafts live in email" problem directly. | Word images and tables aren't carried over (said so in the UI). |
| **The save pipeline is a plain JS module** (`client/src/documentSync.js`), with React only rendering its state. | Logic inside React effects | It can be unit-tested with fake timers: retries, breaker, conflict and draft behavior are all covered by tests rather than by hope. | Slightly more plumbing. |
| **Permission-aware hybrid search**: pgvector embeddings + Postgres full-text, fused by reciprocal rank; access filter applied *before* ranking | A separate vector database, or filtering results after retrieval | Search is where AI features usually leak data. Filtering first and ranking exactly means a top-k can never shrink to nothing after access filtering, and it can never include someone else's document. One database keeps permissions and vectors consistent in a single query. | Exact (non-ANN) search costs O(chunks the caller can see). That's fine into the tens of thousands per user; past that, add HNSW with pgvector's iterative scans. |
| **Index after the response** (`waitUntil`), with an explicit `indexed_version` marker | Embedding inside the save request | Saves keep their latency budget, and a model outage can't block typing. Staleness is visible (`stale: true`) and self-repairing. | A few seconds where search shows the previous version of a just-edited doc. |
| **Tiered retrieval with a degrade mode**: semantic + keyword → keyword only; circuit breaker on the model | Hard dependency on the embedding API | Search keeps working through a provider outage or a disabled account (production runs this way today). The breaker stops retry storms. | Keyword-only results are less forgiving of wording. |
| **Redis (Upstash) for shared rate limits and the query-embedding cache**, in-memory fallback | Per-instance memory only | Serverless instances otherwise each get their own limits. Cached query embeddings make repeat searches free and fast. | Another service; mitigated by the 150 ms timeout and fallback. |
| **Demo sign-in** (pick an account) | OAuth/SSO | Lets reviewers test sharing in seconds. The session, signed cookie, CSRF guard and authorization are all real; only identity proof is mocked. | Not usable with real data until SSO is added. That's the first production task. |

## Why this stack

- **React + TipTap (ProseMirror).** TipTap is a mature, headless editor with real schema control. That control is what makes the sanitize allowlist and the stored format line up. Slate and Lexical were viable, but I'd have spent more time on list/heading edge cases.
- **Express on one Vercel function.** It's a small API, so one deployable unit is easiest to operate and reason about. Each route is plain and testable with supertest.
- **Neon Postgres.** Free, serverless, and offered inside Vercel's Storage tab, so the reviewer deploy path has no paid dependency.
- **Vitest + supertest + PGlite.** The tests hit the real HTTP layer and a real Postgres in about 3 seconds, so they actually get run.

## What happens at 10× traffic (and beyond)

Rough load today: an active editor sends at most one save per ~0.8 s while typing (in practice ≈ one every few seconds), plus one tiny version check every 15 s per open document. Server time per save is ~5 ms (measured p95, about 40 KB document), so compute is not the constraint.

| At | What gets tight | What I'd do |
|---|---|---|
| **10×** (≈1,000 open docs) | ~70 version checks/s and up to a few hundred saves/s: fine for one Neon compute | Nothing structural. Raise Neon compute size, keep the latency gate and probe in place. |
| | `/api/metrics` is per serverless instance | Ship logs to a log drain and build latency/error dashboards there (structured JSON logs with request IDs and per-stage timings already exist). Rate limits are already shared through Redis. |
| | Search cost grows with each caller's visible chunks | Add HNSW with iterative scans, and keep the access filter in the same query. Monitor "effective k after filtering" so recall regressions show up. |
| **100×** | Full-document saves dominate bandwidth and write cost; 15 s polling becomes noise | Switch to delta sync (Yjs updates) over WebSockets, which also brings real-time co-editing; push changes instead of polling |
| | `audit_events` grows without bound | Partition by month and set a retention policy (compliance usually dictates the window) |
| | One database region | Read replicas for listing; keep writes on the primary. Documents are naturally sharded by owner/org if it ever comes to that. |

## Observability

- Every response carries `X-Request-Id`, which also appears in user-facing 5xx messages, and `Server-Timing`.
- One JSON log line per request: route pattern, status, duration, bytes in/out, user, retry attempt. Bytes and duration per request are the cost signal.
- `/api/metrics`: per-route p50/p95/p99 and error counts, plus counters for conflicts, idempotent replays, client retries, rate limits and import rejections by reason.
- `/api/health`: database round trip.
- `npm run probe -- <url>`: the real user journey against production, with p95s, for after every deploy.

## Delivery and operations

- **One path to production:** `npm run release` (locally or from `deploy.yml`). Gate → record the current deployment → build a candidate without moving the domain → promote → probe production → automatic `vercel rollback` on failure, with a `releases.log` record per run. Vercel's Git auto-deploys are disabled, so nothing bypasses the gate.
- **Schema changes are versioned:** `schema_migrations` with checksums, an advisory lock against concurrent runners, additive-only migrations so rollbacks stay safe.
- **Watching production:** `monitor.yml` runs the full user-journey probe every 30 minutes and opens or updates an `incident` issue when it fails. `RUNBOOK.md` maps each alert to concrete steps.

## Next 2–4 hours

1. **Version history.** Snapshot on a timer and on "Keep mine", with restore. This makes conflict resolution reversible.
2. **SSO (Google/Microsoft OIDC)** in place of demo sign-in.
3. **Real-time presence** ("Bob is viewing"), as a first step toward CRDT co-editing.
