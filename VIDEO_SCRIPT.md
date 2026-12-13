# Walkthrough video script (about 4½ minutes)

The submitted video (`ajaia-docs-walkthrough.mp4`, also `ajaia-docs-deck.pdf`) is a 16-slide product story: problem → solution → product tour on the live app → proof metrics → architecture → scope and roadmap → how I worked. Use this outline to talk over it.

Have two windows ready: a normal one and a private one, both on the live URL. Speak naturally; the bullets are prompts, not lines to read.

## 0:00–0:30 · The problem

- "Ajaia works with regulated clients: healthcare, government, finance. For a team like that, a shared-docs tool fails in three ways: work gets lost when two people save over each other, access leaks between client teams, and the real drafts sit in `.docx` attachments."
- "So I built a small editor that's deliberately strong in those three places, and ordinary everywhere else."

## 0:30–1:45 · Main flow (window 1, as Alice)

- Sign in as **Alice** (one click, demo accounts). Point at **My documents** vs **Shared with me** and the role badges.
- **New document** → rename it in the title → type a heading (H1 button), a bulleted list, bold/italic/underline. Point at **"Saved just now"**.
- Refresh the page → everything is still there, formatting intact.
- Back to the list → **Import file** → pick a `.docx` (e.g. `tests/fixtures/discovery-summary.docx`) → it opens as a new editable doc with headings and underline preserved. Mention: "txt, md and docx up to 4 MB; images and tables from Word aren't imported, and the UI says so."

## 1:45–2:45 · Sharing (both windows)

- In Alice's doc → **Share** → add `carol@example.com` as **Viewer**. Show the **Activity** list recording it.
- Window 2 (private) → sign in as **Carol** → the doc is under **Shared with me**, opens read-only with a clear banner, no toolbar.
- Back as Alice → switch Carol to **Editor**. Say: "Access is checked inside every database query, so a document you can't see is never even loaded, and a stranger gets the same 'not found' as a document that doesn't exist."

## 2:45–3:15 · Never losing work (the part I'm proudest of)

- Have Carol (now editor) and Alice edit the same doc; save as Carol, then type as Alice → **"Carol saved a newer version"** → show **Load theirs / Keep mine**. "No silent overwrite, ever."
- Mention the offline path (or show it locally if you recorded it): "If the server drops, you keep typing. Edits are held on your device, a circuit breaker stops hammering the server, and it syncs when it's back. I tested that by killing the server mid-sentence."

## 3:15–3:30 · Search that respects access

- As Carol, search a phrase from Alice's private doc → nothing. Share it → search again → it appears. "Access is filtered inside the search query, before ranking, so the AI layer can never become the leak."
- Search nonsense → "No documents you have access to match": a first-class "no evidence" answer, not a weak guess.

## 3:30–4:15 · How it's built and how I know it works

- Open `PRODUCTION.md` briefly: "I wrote latency budgets, cost drivers, failure classes and evaluation gates before picking components."
- Stack in one breath: "React + TipTap, Express as one Vercel function, Neon Postgres in production and embedded Postgres locally, so the tests run the same SQL."
- Terminal: `npm run verify` (56 tests including a search recall gate, latency gate, build), then `npm run probe -- <live-url>`, which runs the real journey against production and reports p95s.

## 4:15–4:45 · What I cut and how I used AI

- Cut on purpose: real-time co-typing, comments, version history, real SSO. "Version history is next; it makes 'Keep mine' reversible."
- AI: "I used Claude Code as my coding assistant, but I worked in checkpoints: frame the problem, write the production spec, build a slice, verify it, then move on. Each checkpoint had a guardrail and a verification step. That's how I caught real bugs in generated code, like a save firing for read-only users and Word underline being dropped. They're all in `AI_WORKFLOW.md`."
