# Runbook

How Ajaia Docs ships, how to tell whether it's healthy, and what to do when it isn't.

## Ship

| What | Command | What it guarantees |
|---|---|---|
| Pre-release gate | `npm run verify` | 56 tests (access matrix, races, hostile input, golden imports, save pipeline, search recall@3, migrations), latency budgets, production build |
| Release | `npm run release` | Gate → record current production deployment → deploy candidate **without** moving the domain → (probe candidate, if a bypass secret is set) → promote → probe production → **automatic rollback** on failure. Every run appends a JSON line to `releases.log`. |
| CI/CD | push to `main` | `.github/workflows/deploy.yml` runs the same `npm run release` (with `SKIP_VERIFY` after its own verify job). One release at a time (concurrency group), never cancelled midway. Vercel's Git auto-deploys are off (`vercel.json`), so the script is the only path to production. |
| Database changes | add a migration to `MIGRATIONS` in `server/db.js` | Applied once, in order, inside a transaction holding an advisory lock, at build time. Editing an applied migration fails the build (checksum drift). |

## Is it healthy?

| Signal | Where | Healthy |
|---|---|---|
| Liveness + dependencies | `GET /api/health` | `{"status":"ok","rateLimit":"redis",...}` (`memory` means Redis isn't configured) |
| Per-route latency, errors, counters | `GET /api/metrics` | per-instance view; see thresholds in `PRODUCTION.md` |
| Real user journey | `npm run probe -- <url>` (also every 30 min via `monitor.yml`) | `PROBE PASSED`, keystroke → saved p95 < 2 s |
| Logs | Vercel → Logs (JSON lines with `requestId`, `route`, `durationMs`, `stages`) | no `level: error` |

Every 5xx shown to a user carries a reference (`requestId`, first 8 characters). Search the logs for it to find the exact request.

## Incidents

### Saves failing (users see "Offline: changes kept on this device")
Users lose nothing: edits are on their devices and sync when the API recovers.
1. `curl -s <prod>/api/health`. A 503 means the database is unreachable. Check Neon status and the project's Neon resource in Vercel → Storage.
2. If it started right after a release: `vercel rollback` (or re-run the release of the previous commit). The release script records the previous deployment ID in `releases.log`.
3. Look in the logs for `level: error` on `PATCH /api/documents/:id` and follow the `requestId`.

### Many "Someone else saved a newer version" conflicts
Not an outage; it's real concurrent editing. Watch `save_conflict` against `save_saved` in `/api/metrics`. Above about 2% per day, prioritize real-time co-editing (see `ARCHITECTURE.md`).

### Search in "keyword mode"
Expected while the embedding provider is unavailable. Check `embed_breaker_opened` / `search_embed_failures` in `/api/metrics`, and the reason in the logs (`embedding gateway returned 403` means AI Gateway isn't enabled for the account). Search stays available; no action is needed for correctness.

### `search_access_violations` > 0
**Security incident.** The output guardrail caught a search candidate outside the caller's access (and dropped it). Freeze releases, find the request in the logs, and add a failing test to `tests/search.test.js` before fixing.

### Rate limiting misbehaving
`/api/health` showing `rateLimit: memory` in production means Redis env vars are missing; check Vercel → Storage → Upstash. A rising `ratelimit_degraded` count means Redis is slow or down and limits have fallen back to per-instance memory. Users aren't blocked.

### Build fails with "Migration … was modified after it was applied"
Someone edited an existing migration. Revert that edit and add a new migration instead.

## Rollback

```bash
vercel rollback <deployment-id-or-url>   # instant alias switch; get IDs from releases.log or `vercel ls`
vercel promote <deployment-url>          # roll forward again once fixed
```

**Last drill (2026-12-12):** `vercel rollback` to the previous deployment took 4 s and the production probe passed on it (so the older build runs fine against the newer schema). `vercel promote` back took 3 s and the probe passed again.

Schema migrations are additive (`ADD COLUMN IF NOT EXISTS`, new tables), so the previous build keeps working against the newer schema. Keep it that way: no destructive migration in the same release as the code that stops using a column.
