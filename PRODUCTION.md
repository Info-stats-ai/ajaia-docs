# Production spec — Ajaia Docs

Written before naming components. Every component in the codebase exists to satisfy a row here.
Numbers marked **(measured)** are verified by `npm run gate:latency`; the rest are design targets.

The one outcome that matters: **"what I typed is durably saved, and only the people I chose can see it."**

---

## L — Latency

**End-to-end p95: keystroke → "Saved" ≤ 2,000 ms.**

| Stage | Sub-budget | Owner |
|---|---|---|
| Autosave debounce (idle after last keystroke) | 800 ms | `client/src/useAutosave.js` |
| Serialize editor → HTML | ~20 ms | TipTap `getHTML()` |
| Network round trip | ~150 ms | deployment region |
| Server: auth + validate + sanitize + one atomic Postgres write (`PATCH /api/documents/:id`) | **p95 ≤ 100 ms** (gate measures ~5 ms app time; the probe measures it on Vercel + Neon) | `server/app.js`, `server/documents.js` |
| Response → UI status | ~30 ms | React |
| Reserve (absorbs one fast retry at 500 ms + jitter) | ~900 ms | retry policy |

Other server budgets (p95, measured by the gate): open document `GET /api/documents/:id` ≤ 50 ms,
list `GET /api/documents` ≤ 50 ms, import of a ≤ 4 MB `.docx` ≤ 1,500 ms (4 MB because Vercel caps request bodies at 4.5 MB).

Every response carries `Server-Timing: app;dur=<ms>` so a slow save can be attributed to network vs. server from the browser devtools.

## C — Cost

There is no LLM in the request path, so cost = compute + storage + egress. The three numbers:

| Number | Definition | Control |
|---|---|---|
| **Cost per successful outcome** | bytes written + CPU per *successful save* | Debounce + dirty-check (no-op saves are never sent); server short-circuits a save whose content is unchanged (no write). Full-document payload capped at 1 MB. |
| **Cost per active user / month** | ≈ saves/user/month × avg payload | Worst case for a user typing continuously 30 min/day: ≤ 2,250 saves/day (one per debounce window). Typical documents are 5–50 KB → a single small instance serves hundreds of concurrent editors. Next lever: send deltas instead of the full doc (see "Next"). |
| **Burn rate per failure mode** | extra traffic caused by retries, conflicts, rejected uploads | Client retries use exponential backoff with jitter; after 3 consecutive failures a **circuit breaker** opens and the client stops calling the server for 30 s (edits keep going to the local draft), then sends one probe save. No retry storm against an unhealthy server. Each retry is tagged `X-Retry-Attempt`, so `/api/metrics` reports retry traffic as its own counter. Server-side rate limits: 120 writes/min/user, 10 imports/min/user, 20 sign-ins/min/IP. |

## F — Failure classes and their fallbacks

| # | Failure class | What the user sees | Fallback / policy | Tested in |
|---|---|---|---|---|
| F1 | Network down / server 5xx during save | "Offline — changes kept on this device" | Every change is mirrored to `localStorage` first. Retry with backoff (0.5 s, 1 s, … up to 8 s, with jitter); circuit breaker opens after 3 consecutive failures (30 s cooldown, then one probe); **Retry now** button and the browser `online` event close it early. On reopen, an unsent local draft is offered for restore, rebased on the version it was written against so it can't silently overwrite newer work. | `documentSync.test.js`; browser walkthrough (server killed mid-edit) |
| F2 | Save applied but response lost, client retries | Nothing — it just says "Saved" | **Idempotent save**: a retry carrying a stale `baseVersion` whose payload equals the current server state returns 200 instead of a false conflict. | `api.test.js › idempotent retry` |
| F3 | Two people edit the same doc (stale client state) | Banner: "Someone else saved a newer version" with **Load theirs** / **Keep mine** | Optimistic concurrency on `version`; server returns 409 + the current copy. Never silent last-write-wins. On tab focus the client re-checks the server version (explicit invalidation of stale state). | `api.test.js › conflict` |
| F4 | Access revoked or downgraded mid-session | "You no longer have access" / editor switches to read-only | 404 (revoked) stops autosave and keeps the local draft; 403 (downgraded to viewer) flips to read-only. | `api.test.js › access matrix` |
| F5 | Session expired | Redirect to sign-in, draft kept locally | 401 handling in `api.js`. | `api.test.js › 401` |
| F6 | Bad import (wrong type, spoofed extension, corrupt `.docx`, non-UTF-8 text, too big, empty result) | A specific, actionable error; no document created | Type checked by extension **and** content sniffing; conversion runs before any DB write; an import that yields no readable text is rejected rather than creating an empty doc that looks like success. | `importers.test.js`, `api.test.js › import` |
| F7 | Hostile content (XSS in pasted HTML, in `.docx`, in titles) | Formatting kept, scripts gone | Server-side allowlist sanitization on **every** write and import; strict CSP; titles are plain text. | `api.test.js › sanitization` |
| F8 | Function crash / redeploy / cold start | Nothing lost that was acknowledged as "Saved" | "Saved" is shown only after Postgres commits; the server keeps no state between requests; migrations run at build time, never on a cold start. | probe |
| F9 | Neon free tier asleep (first request after idle is slow) | A brief "Saving…" | Absorbed by the 15 s request timeout and retry policy; `/api/health` wakes it. | probe |

## E — Evaluation

**Pre-release gate** (`npm run verify`, run in CI on every push; a red gate blocks the merge):
1. Integration tests against the real HTTP app and a real Postgres (PGlite, same SQL as production), focused on what evals routinely miss:
   - **Identity boundaries**: full access matrix (owner / editor / viewer / stranger × read / write / rename / share / delete); share with self; share with unknown user; re-share changes role instead of duplicating; revoke then access.
   - **Time / version boundaries**: stale `baseVersion` → 409; idempotent retry → 200.
   - **Adversarial inputs**: `<script>`, `onerror=`, `javascript:` URLs, oversized payloads, 10 KB titles, spoofed file extensions, binary-as-text, empty files.
   - **Importer golden files**: `.md`, `.txt`, `.docx` → expected headings / lists / bold.
2. Latency gate: drives each budgeted route several hundred times in-process and fails if server p95 exceeds the budget above.
3. Production build must succeed.

**Post-release drift watcher**:
- `GET /api/metrics` — per-route count, p50/p95/p99, 4xx/5xx counts; counters for conflicts, retries, idempotent replays, import rejections by reason, bytes saved.
- `GET /api/health` — DB round-trip check, for the platform's health probe.
- One structured JSON log line per request with `requestId` (also returned as `X-Request-Id` and shown in UI error messages so a user report maps to a log line).

Alert thresholds (documented, to wire into a pager once there is one):

| Signal | Threshold | Why it matters |
|---|---|---|
| Save 5xx rate | > 1 % over 5 min | Users are falling back to local drafts |
| `PATCH` p95 | > 100 ms over 15 min | End-to-end budget at risk |
| Conflict rate (409 / saves) | > 2 % over 1 day | Real concurrent editing demand → prioritize real-time collaboration |
| Retry share | > 5 % of save traffic | Network or capacity degradation; cost burn |
| Import rejections | sudden shift in reason mix | Users bringing file types we don't support yet |

## Security and compliance boundaries

**Trust zones:** browser (untrusted) → API (the only authorization boundary) → Postgres (trusted, never reachable directly).

- **Authorization is enforced at query time, not after retrieval.** Every document read or write goes through one SQL query that joins on ownership/share rows for the current user; a document the user cannot access is never loaded into memory. Inaccessible and non-existent documents both return **404**, so IDs can't be probed for existence. Document IDs are random UUIDs.
- **Roles:** `owner` (everything, incl. share/delete), `editor` (read + write), `viewer` (read only). Only the owner can change sharing.
- **Authentication (explicit scope cut):** seeded demo accounts with one-click sign-in, no passwords. The session is a signed, `HttpOnly`, `SameSite=Lax` cookie (`Secure` in production). Mutating requests must be JSON or multipart, which together with SameSite blocks cross-site form CSRF. Real auth (OIDC/SSO) is the first thing to add before any real data.
- **Input handling:** HTML allowlist sanitization server-side; size caps (1 MB document, 200-char title, 4 MB upload); uploads are processed in memory and never written to disk under user-controlled names.
- **Audit log:** create, import, rename, share, role change, revoke and delete are written to `audit_events` (actor, action, document, target, timestamp). Owners can see a document's activity in the Share dialog.
- **Headers:** Helmet on API responses and the same CSP/HSTS/nosniff set in `vercel.json` for the static UI (Vercel serves it from its CDN, not Express); rate limits as above.
- **Known serverless limitation:** rate limits and `/api/metrics` are per function instance. Structured logs are the source of truth in production; Redis-backed limits are the next step (see ARCHITECTURE.md).
- **Data handling:** only seeded names/emails are stored; deleting a document hard-deletes its content and shares (cascade) while the audit log keeps the document ID only.
- **Out of scope, stated:** real identity provider, encryption at rest, backups/PITR, multi-region, data-subject export.

## Guardrails, layer by layer

Cheap checks run first, so bad requests are rejected before they cost a database round trip or a model call.

| Layer | Where | Guardrails | Failure it prevents |
|---|---|---|---|
| **1. Edge / input** | every `/api` request | CSRF client-header check; signed `HttpOnly` session; rate limits per user / IP (**Upstash Redis** shared across instances, in-memory fallback if Redis is missing, erroring or slower than 150 ms; counted as `ratelimit_degraded`); JSON and upload size caps | Forged cross-site writes, floods, oversized payloads |
| **2. Schema / business rules** | route handlers | Title 1–200 chars, no control characters; content ≤ 1 MB; `baseVersion` required on saves; roles limited to `viewer`/`editor`; no sharing with yourself or unknown users; malformed IDs answer 404 before reaching SQL; search query 2–200 chars, single value, control characters stripped; uploads checked by extension *and* content sniffing, UTF-8 validated | Invalid state, enumeration, parser abuse |
| **3. Content** | every write and import | HTML allowlist sanitization matching the editor; `javascript:` links stripped; imports that yield no readable text are rejected | Stored XSS, hostile `.docx`/`.md` |
| **4. Action / authorization** | inside each SQL statement | Permission check in the same statement as the action (owner-only delete and share, editor-or-owner writes); version check inside the `UPDATE`; inaccessible = 404 | TOCTOU races, privilege escalation, existence leaks |
| **5. Retrieval** | search SQL | Access filter applied *before* ranking and `LIMIT` (exact search over the caller's corpus); only chunks matching the document's `indexed_version` are eligible | Cross-tenant leakage via search, stale text surfacing |
| **6. Output** | search response, model responses | Every search hit re-verified against the caller's access while hydrating (drops are counted as `search_access_violations` and logged at error level); "no evidence" returned instead of weak matches (cosine < 0.25 with no keyword support); embedding responses validated for count and dimension before storage; snippets are plain text | Leaks from a future query bug, confident wrong answers, corrupt vectors |
| **7. Dependency** | model and Redis calls | Timeouts (query embed 1.5 s, index embed 4 s, Redis 150 ms); **embedding circuit breaker** (3 failures → 60 s fail-fast); keyword-only search as the degrade mode; query-embedding cache (Redis, 24 h) | Retry storms, cost burn during provider outages, latency spikes |

## Search: latency and cost

| Stage (reported in `Server-Timing`) | Budget | Notes |
|---|---|---|
| `embed`: query embedding | ≤ 1,500 ms timeout; usually a cache hit or about 100–300 ms | Skipped entirely while the breaker is open |
| `db`: semantic + keyword retrieval (in parallel), hydrate/re-verify, repair check | **p95 ≤ 150 ms server-side** (gate measures about 12 ms) | Exact search, no ANN index, so recall after filtering is 100% |
| Indexing | runs after the response (`waitUntil`) | Never on the save path; saves keep their 100 ms budget |

Cost per successful search ≈ one cached-or-fresh query embedding (`text-embedding-3-small`, ~10 tokens) + 3 SQL round trips. Indexing costs one embedding call per changed document (all chunks in one batch); `embed_tokens` in `/api/metrics` tracks spend. Retrieval quality is gated in CI by a golden set (recall@3 ≥ 85%) in `tests/search.test.js`.

**Current production state:** the AI Gateway returns 403 until free credits are activated on the Vercel account (that needs card verification), so production runs in the documented keyword-only degrade mode. The breaker keeps that from costing latency. Enabling the gateway switches it to hybrid search with no code change.

## Next (with another 2–4 hours)

1. Real-time co-editing via Yjs CRDT over WebSocket, which also turns full-document saves into deltas (cost) and makes F3 rare (failure).
2. Version history (snapshots on a timer + restore) — protects against the "Keep mine" overwrite in F3.
3. Real auth (OIDC) and Postgres with daily backups for a multi-instance deployment.
