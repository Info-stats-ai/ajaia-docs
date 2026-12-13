# Submission: Ajaia Docs

## Links

- **Live app:** https://ajaia-docs-gamma-umber.vercel.app  (health: https://ajaia-docs-gamma-umber.vercel.app/api/health)
- **Walkthrough video (3:06, product deck + live app):** https://drive.google.com/file/d/1-ea6KZDKh4cN511NmD4S_izY0tCTwWXB/view
- **Drive folder:** https://drive.google.com/drive/folders/1HfkgGpAoCugVza1eLaYbAIfyojHVWM_E
- **Source (public GitHub):** https://github.com/Info-stats-ai/ajaia-docs (also as `ajaia-docs-source.zip` in this folder)

## Test accounts (no password, pick one on the sign-in screen)

| Account | Starts with |
|---|---|
| `alice@example.com` | Owns *Welcome to Ajaia Docs* (Bob = editor); can **view** Bob's *Q3 planning notes* |
| `bob@example.com` | Owns *Q3 planning notes* (Alice = viewer); **editor** on Alice's welcome doc |
| `carol@example.com` | Nothing shared yet, so use her to test granting and revoking access |

Tip: use a normal window and a private window to be two people at once.

## What's included

| File / folder | What it is |
|---|---|
| `README.md` | What works, the two-minute sharing walkthrough, local setup, tests, deploy steps, scope cuts |
| `ARCHITECTURE.md` | Architecture note: decisions vs. alternatives, trade-offs, 10× scaling, stack choice, observability |
| `PRODUCTION.md` | Production spec written before building: latency budgets, cost drivers, failure classes and fallbacks, evaluation gates, security boundaries |
| `AI_WORKFLOW.md` | AI workflow note: tools, where AI helped, what I changed or rejected, bugs caught, how I verified |
| `RUNBOOK.md` | How it ships (deterministic release with auto-rollback), health signals, incident playbooks, rollback |
| `VIDEO_SCRIPT.md` | Narration outline, if a voiced walkthrough is wanted later |
| `ajaia-docs-walkthrough.mp4` | The walkthrough video: a 16-slide product story built around the live app (also linked above) |
| `ajaia-docs-deck.pdf` | The same 16 slides as a PDF deck: problem, solution, product tour, proof metrics, architecture, scope and roadmap, how I worked |
| `VIDEO_URL.txt` | Link to the walkthrough video |
| `screenshots/` | Screens of the main flows |
| `server/`, `api/`, `client/` | Source: Express API, Vercel function entry, React + TipTap UI |
| `tests/` | 56 automated tests: API access matrix, conflicts, adversarial input, golden-file imports, save pipeline, search (golden recall@3 gate, permissions, degrade modes, circuit breaker) |
| `scripts/` | `release.sh` (deterministic release + auto-rollback), `migrate.js` (versioned, checksummed migrations), `latency-gate.js` (pre-release p95 gate), `probe.js` (production journey check) |
| `.github/workflows/` | `ci.yml` (PR gate), `deploy.yml` (release on merge to main), `monitor.yml` (production probe every 30 min, opens an incident issue on failure); `dependabot.yml` |
| `vercel.json`, `.env.example`, `package.json` | Deploy and run configuration |

## Status

**Working end to end:** create / rename / edit / delete; rich text (bold, italic, underline, H1–H3, bulleted and numbered lists); autosave with clear status; import of `.txt` / `.md` / `.docx` into new documents; Owner / Editor / Viewer sharing with an activity log; owned vs. shared views; conflict detection with *Load theirs / Keep mine*; offline and failure handling (retries, circuit breaker, on-device drafts, restore); persistence in Postgres; permission-aware search (semantic + keyword, with a keyword-only degrade mode); layered guardrails; Redis-backed rate limits with in-memory fallback; deterministic release pipeline with automatic rollback; versioned migrations; scheduled production monitor.

**Partial, and why:** semantic search is built and tested, but production runs keyword-only until AI Gateway credits are activated on the Vercel account (that needs card verification, which I didn't want reviewers or this submission to depend on). Redis (Upstash) is live in production for shared rate limits and the query-embedding cache.

**Intentionally not built:** real-time co-typing, comments and suggestions, version history, export, real SSO, Word images and tables.

**Next 2–4 hours:** version history with restore, Google/Microsoft SSO, presence indicators ("Bob is viewing"), then CRDT-based real-time editing.
