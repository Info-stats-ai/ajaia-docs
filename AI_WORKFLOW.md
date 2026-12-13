# AI workflow note

## How I worked

I treated this like a production change, not a demo. I used an AI coding assistant to go fast, but I ran the work in **checkpoints**. Each one had a **guardrail** that had to hold and a **verification step** before I moved on. Nothing reached the next stage on trust.

| Checkpoint | Guardrail I set | How I verified before moving on |
|---|---|---|
| 1. Problem framing | No building until I could state Ajaia's real problem. I researched the company first: an AI consultancy serving regulated clients. | The scope cuts and the "never lose work, never leak it" focus trace back to that framing |
| 2. Production spec | `PRODUCTION.md` written *before* choosing components: latency budget, cost drivers, named failure classes, evaluation gates, security boundaries | Every feature had to map to a row in the spec, and I cut anything that didn't |
| 3. Backend slice | Authorization inside each SQL statement; one atomic statement per write; sanitize on every write | Integration tests for the full owner/editor/viewer/stranger matrix, concurrent writers, hostile input |
| 4. Save pipeline | No silent overwrites, nothing lost offline | Unit tests with fake timers for retry, circuit breaker, conflict and drafts; then I killed the server mid-sentence in a real browser |
| 5. UI | Every failure state has a visible, honest message | Clicked through every flow as three users: conflict, offline, expired session, read-only, live updates |
| 6. Deploy | Probe production after every deploy; no paid dependency for reviewers | `npm run probe` against the live URL; it caught the Vercel ESM crash on the first deploy |
| 7. Search and guardrails | Filter by access *before* ranking; "no evidence" beats a weak guess; every dependency has a timeout and a fallback | Golden-set recall gate in CI; permission tests incl. revoke; degrade-mode tests |
| 8. Release process | One deterministic path to production with automatic rollback | Ran a real release, then a rollback drill (4 s back, 3 s forward, probe green both ways) |

## Tools

- **Claude Code (Claude Opus)** as my coding assistant. It generated most of the code and first drafts of the docs from my direction, ran the tests, and drove a browser for walkthroughs.
- **Browser automation** (Claude's built-in browser and Claude in Chrome) for end-to-end checks, the deploy sign-ins and recording the captioned demo.
- **Web search** to ground the problem in what Ajaia actually does.

## Where AI materially sped me up

- **Volume at good quality.** Routes, React screens, CSS, a hand-built `.docx` fixture and a 56-test suite came quickly, so my time went into decisions, edge cases and verification.
- **Breadth of verification.** Walking the app as three different users and re-running the production probe after every change cost minutes instead of hours.

## What I changed or rejected

- **Storage, twice.** The first plan used `better-sqlite3`; its native build failed. When I chose Vercel, I rejected a file database entirely, because serverless disks are wiped. I moved everything to Postgres: Neon in production, PGlite in tests, so the tests run the same SQL as production.
- **Interactive transactions.** I rejected them for serverless. Every write became one atomic statement with the permission check inside it.
- **A tempting retry loop.** With the embedding API failing, the first version retried the model on every search. I rejected that and required a circuit breaker.
- **Paid dependencies.** Semantic search needs AI Gateway credits that require card verification, so I kept a keyword-only degrade mode as the shipped behavior rather than making reviewers depend on it.

## Bugs my checkpoints caught

| Caught at | Problem | Fix |
|---|---|---|
| Backend tests | Untyped Postgres parameters in `INSERT … SELECT` would fail on UUID/int columns | Explicit casts |
| Golden-file tests | Word underline silently dropped on import | Mapped explicitly; pinned by the golden file |
| Browser walkthrough (viewer) | Toggling read-only fired an editor "update", queuing pointless saves that viewers got 403s for | Toggle without the event; no-op edits never sent (test added) |
| First Vercel deploy | `sanitize-html` loaded an ESM-only parser with `require()` → 500s | Pinned a dual-format parser; re-ran the whole probe on Node 20 |
| Search tests | A `FOR UPDATE` lock in a CTE silently dropped inserted rows | Removed the lock; search trusts only chunks matching the indexed version |
| Production logs | Every search retried a failing model (+1.3 s, wasted calls) | Circuit breaker; stranger search 1,374 ms → 137 ms |
| Latency gate (blocked a release) | Each autosave re-embedded the whole document, a cost bug | Per-document coalescing; 20 saves → 4 runs (test added) |
| First run of the release script | macOS bash 3.2 empty-array bug and a SIGPIPE abort | One wrapper for every Vercel call; capture before parsing |

## How I verified correctness, UX and reliability

1. `npm run verify`: 56 tests (incl. a retrieval recall gate), latency budgets per route, production build. CI runs the same gate.
2. A browser pass of every failure class, as three different users.
3. `npm run release`: gate → candidate → promote → production probe → automatic rollback, plus a rollback drill.
4. `npm run probe` against the live URL: the real journey over the network, checked against the 2 s keystroke-to-saved budget.
