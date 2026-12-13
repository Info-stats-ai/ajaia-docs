# Ajaia Docs

A small document editor for teams that share client work: write with real formatting, bring existing `.docx` / `.md` / `.txt` files in, and share with clear **Owner / Editor / Viewer** roles, without ever losing what you typed.

- **Live app:** https://ajaia-docs-gamma-umber.vercel.app
- **Code:** https://github.com/Info-stats-ai/ajaia-docs (CI, deploy and production-monitor workflows run here)
- **Demo accounts (no password):** `alice@example.com`, `bob@example.com`, `carol@example.com`. Pick one on the sign-in screen.
- **Walkthrough video:** see [`VIDEO_URL.txt`](VIDEO_URL.txt)
- **Docs in this repo:** [`ARCHITECTURE.md`](ARCHITECTURE.md) (decisions and trade-offs) · [`PRODUCTION.md`](PRODUCTION.md) (latency, cost, failure and security spec) · [`RUNBOOK.md`](RUNBOOK.md) (ship, monitor, incidents, rollback) · [`AI_WORKFLOW.md`](AI_WORKFLOW.md) · [`SUBMISSION.md`](SUBMISSION.md)

## What works

| Area | What you can do |
|---|---|
| Home | A clean home screen: **+ New document** and **Import file** up top (or drag a file anywhere onto the page), a pill search bar (`/` to focus), an **All / My documents / Shared with me** filter, document rows with role, sharing and last edit at a glance, and a confirm dialog before deleting. |
| Documents | Create, rename (click the title), edit, delete (owner only). Autosaves about a second after you stop typing; the header always says *Saving… / Saved / Offline*. |
| Formatting | Bold, italic, underline, Heading 1–3, normal text, bulleted and numbered lists, undo/redo. Standard shortcuts (⌘B, ⌘I, ⌘U, ⌘Z). |
| Import | **Import file** on the home screen turns a `.txt`, `.md` or `.docx` (up to 4 MB) into a new document you own. Headings, lists, bold, italic, underline and links are kept. **Images and tables in Word files are not imported.** Anything else is rejected with a specific reason, and no half-made document is created. |
| Sharing | The owner opens **Share**, adds people by email as **Viewer** (read) or **Editor** (read + write), changes roles or removes access. The home screen separates **My documents** from **Shared with me**. Every share, role change, rename, import and delete appears in the document's **Activity** list. |
| Search | The search box on the home screen finds documents **you can open**, by meaning (embeddings) and by words. Each result says how it matched. Nonsense queries say "no match" instead of guessing. If the embedding model is unavailable, search stays up in keyword mode (that's the current production state; see `PRODUCTION.md`). |
| Safety | Two people saving over each other get a **Load their version / Keep mine** choice instead of a silent overwrite. If the network or server drops, you keep typing; changes are held on your device and sync when it's back. If your access is removed or downgraded mid-edit, the editor says so and switches off editing. |

## Try the sharing flow in two minutes

1. Sign in as **Alice**. She owns *Welcome to Ajaia Docs* (Bob is an editor) and can only view Bob's *Q3 planning notes*.
2. Open *Welcome…*, type something, watch it say **Saved**. Click **Share**, add `carol@example.com` as **Viewer**.
3. Open a second browser (or a private window), sign in as **Carol**: the doc is under *Shared with me*, read-only.
4. Back as Alice, change Carol to **Editor** in the Share dialog. Carol's view picks up the change within ~15 seconds (or when she refocuses the tab).

## Run it locally

Requirements: **Node.js 20.19+** (22, 24 and 26 also tested). Nothing else: no database to install.

```bash
npm install
npm run build
npm start
```

Open http://localhost:3001. The app uses an embedded Postgres (PGlite) stored in `./data/pglite`, seeded with the three demo accounts and two documents on first start. Delete that folder to reset.

For development with hot reload (API on :3001, UI on :5173):

```bash
npm run dev
```

## Tests and gates

```bash
npm test               # 56 tests: access matrix, conflicts, retries, hostile input, golden imports, save pipeline, search (recall gate, permissions, degrade modes)
npm run gate:latency   # fails if any route's server-side p95 exceeds its budget in PRODUCTION.md
npm run verify         # all of the above + production build (this is what CI runs)
npm run probe -- <url> # post-deploy: the real user journey against a live URL, with p95s
npm run release        # gate → candidate deploy → promote → production probe → auto-rollback (see RUNBOOK.md)
```

## Deploying (Vercel + Neon Postgres)

Day to day, releases go through one deterministic command (or the `deploy.yml` workflow on merge to `main`): `npm run release`. It runs the gate, deploys a candidate without touching the production domain, promotes it, probes production and rolls back automatically if the probe fails. First-time setup:

1. `vercel link` (or import the repo in the Vercel dashboard).
2. In the project's **Storage** tab, add **Neon** (free). It sets `DATABASE_URL`.
3. Redeploy. The build (`npm run vercel-build`) runs migrations and seeds the demo data; the API runs as one serverless function (`api/index.js`), the UI is static.
4. `npm run probe -- https://<your-app>.vercel.app` to confirm the deployment end to end.

`SESSION_SECRET` is optional; without it a stable secret is derived from `DATABASE_URL`.

Optional add-ons. The app runs without them and says which mode it's in at `/api/health`:
- **Upstash Redis** (Storage tab → Upstash → Redis, free) for rate limits shared across instances and a query-embedding cache. It reads `KV_REST_API_URL`/`KV_REST_API_TOKEN` or `UPSTASH_REDIS_REST_URL`/`UPSTASH_REDIS_REST_TOKEN`.
- **Vercel AI Gateway** for semantic search. The deployment authenticates with its own OIDC token, so the only step is activating AI Gateway credits on the account. Locally, set `AI_GATEWAY_API_KEY`, or `EMBEDDINGS=hashing` for an offline test embedder.

## Scope: what I cut on purpose

- **Real-time co-editing** (seeing each other's cursors). Conflicts are detected and resolved explicitly instead; collaborators' saved changes show up within ~15 s. Next step would be Yjs (CRDT) over WebSockets.
- **Real authentication.** One-click demo accounts stand in for SSO. The session, cookie and authorization layers are real; only the "prove who you are" step is mocked.
- **Comments, suggestions, version history, export.** Version history is the first thing I'd add (it also makes "Keep mine" reversible).
- **Images and tables** from imported Word files.

## Project layout

```
api/index.js          Vercel serverless entry (wraps the Express app)
server/               Express app, data access (one SQL statement per write), importers, telemetry
client/src/           React + TipTap UI; documentSync.js is the save pipeline (retry, breaker, drafts, conflicts)
tests/                API, importer (golden files) and save-pipeline tests
scripts/              migrate, latency gate, production probe
```
