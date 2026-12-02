# TaskList — Himanshu's Task Board (GitHub Pages mirror)

Read-only, passcode-locked mirror of the claude.ai task board artifact (slug 9362f145-1d92-4b9e-a8bd-4dac810dfd92). Owner: Hemang Dwivedi; repo on Himanshu-1-1. US spelling. Times in IST.

## Stack
- Static `site/index.html` (no build step, no dependencies; Archivo from Google Fonts). Glass UI in TLS colors (coral #E84040, royal #2B6FD4, bright #3AACF0, crimson #8B2252); P1 cards breathe; reduced motion respected.
- Node 22 standard library scripts only.

## Commands
- Build a snapshot: `node scripts/make_snapshot.mjs docs.json tasks.sealed.json "Dec 3, 6:07 PM IST"` (docs.json = the board's `tasks` documents from db_list, as `{id, data}` or plain task objects).
- Lock locally: `cp tasks.sealed.json site/ && DASH_PASSCODE=... MAIL_KEY="$(cat key.pem)" node scripts/lock_site.mjs site`.
- Syntax check: `node --check scripts/*.mjs`.

## Hard constraints
- Never commit task data in plaintext on any branch. Only `tasks.sealed.json` (sealed with `scripts/seal_key.pub.pem`) on the orphan `tasks-snapshot` branch, force-pushed as a single commit.
- The page renders every value with textContent or escaping; links must be https.
- Never put DASH_PASSCODE or MAIL_KEY in the repo, a commit message or a chat. MAIL_KEY is TaskList's own key (Dec 3, 2026), not the campaign dashboard's.
- This site is view-only. Edits happen on the claude.ai board; do not add write paths here.
- Keep `make_snapshot.mjs` WHITELIST in step with the fields `site/index.html` reads.
