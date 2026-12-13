# How I used AI on this project

## Tools

- **Claude Code (Claude Opus)** in the Claude desktop app. It wrote most of the code and drafts of these documents, ran the tests, and drove a real browser to click through the app.
- **Claude's built-in browser and Claude in Chrome** for end-to-end checks and the Vercel sign-in.
- **Web search** to check what Ajaia actually does before deciding what problem to solve.

## Where AI materially sped things up

- **Boilerplate at full quality.** Express routes, the React screens, CSS, test scaffolding and a hand-built `.docx` fixture appeared in minutes, so the time went into decisions instead of typing.
- **Breadth of tests.** The 56 tests: the full owner/editor/viewer/stranger access matrix, two writers racing on the same version, hostile HTML, spoofed file types and rate limits. That's a suite I would have trimmed under time pressure.
- **Browser verification.** It clicked through every flow as three different users, including stopping the server mid-edit to prove the offline path works.

## What I steered, changed or rejected

- **Production framing.** I gave it a latency / cost / failure / evaluation checklist and asked for a written spec (`PRODUCTION.md`) *before* components were chosen. Every feature had to map to a row in that spec.
- **Problem first, grounded in the company.** Before building further, I stopped and had it research Ajaia's business (an AI consultancy serving regulated industries). That's why the depth went into access control, audit trail and never losing work rather than more formatting buttons.
- **Storage, twice.** Its first plan used `better-sqlite3`. The native build failed on my machine, so it moved to Node's built-in SQLite. Then I chose **Vercel** for hosting, and a file database silently loses data on serverless. We moved to Postgres: Neon in production, PGlite locally, so tests run the same SQL.
- **Single-statement writes.** On serverless I wanted no interactive transactions, so every write became one atomic SQL statement with the permission check inside it.

## Bugs that verification caught in AI-written code

| Caught by | Problem | Fix |
|---|---|---|
| Tests (first Postgres run) | Postgres treats untyped parameters in `INSERT … SELECT $1` as text, so inserts into UUID/integer columns would have failed | Explicit casts on every parameter |
| Golden-file import tests | Word underline was silently dropped (the converter ignores it by default) | Mapped underline explicitly; the golden file now pins it |
| Browser walkthrough as a *viewer* | The editor library fires an "update" event when toggling read-only, so every document open queued a useless save, and viewers got a 403 that blocked live updates | Toggle without the event, and the save pipeline now ignores any edit identical to what the server already has (with a test) |
| Rate-limiter warning | Sign-in limiting by raw IP could be dodged by rotating IPv6 addresses | Normalized IPv6 keys |
| Browser walkthrough | Demo documents showed an empty Activity log | Seeded their create/share history |
| First Vercel deploy (500s) | `sanitize-html` loads an ESM-only parser with `require()`, which Vercel's runtime rejects (my local Node 26 allowed it) | Pinned the parser to a dual CJS/ESM version, then proved it by running the whole probe under Node 20 |
| Search tests (zero results) | A `FOR UPDATE` lock in a CTE made Postgres silently drop the chunks inserted by the same statement | Removed the lock; search now only trusts chunks whose version matches the document's indexed version |
| Latency gate (release blocked) | Every autosave (about one per second while typing) re-embedded the whole document: a cost bug that also slowed saves past their 100 ms budget | Indexing is coalesced per document (one run in flight + one queued); 20 saves → 4 runs; a test pins it |
| First real run of the release script on macOS | bash 3.2 treats an empty array as unbound under `set -u`, and `awk` exiting early sent SIGPIPE to the Vercel CLI, aborting silently | A single `vc()` wrapper for every Vercel call; capture output before parsing. Then a real release plus a rollback drill (4 s back, 3 s forward, probe green both ways) |
| Production logs | With the embedding API returning 403, every search retried the model, adding about 1.3 s and burning calls | Added a circuit breaker on the embedder (3 failures → 60 s fail-fast), with a test; stranger search went from 1,374 ms to 137 ms |

## How I verified correctness, UX and reliability

1. **`npm run verify`** (also the CI gate): 56 tests (including a retrieval recall@3 gate on a golden set), then a latency gate that fails the build if any route's server-side p95 exceeds its budget, then a production build.
2. **Manual browser pass of each failure class.** Conflicting edits; the server killed mid-typing (the offline banner, circuit breaker, edits kept on the device); an expired session followed by "Restore them"; a viewer's read-only state; live pick-up of a collaborator's change.
3. **`npm run release`**, the same deterministic pipeline locally and in CI: gate → candidate → promote → production probe → automatic rollback, plus a rollback drill.
4. **`npm run probe` against the live Vercel URL.** It runs the real journey over the network (create, 30 saves, open, stranger denied, share, viewer can't write, stale write gets 409, import, cleanup) and checks the keystroke-to-saved p95 against the 2-second budget.

I read every diff and made the calls on scope and trade-offs. Where AI output was wrong, the tests or the browser told me, not luck.
