# TaskList — Himanshu's Task Board

Editable kanban for Himanshu Pratap Singh on GitHub Pages, data in Supabase (project `vgiwspfufdsggceiwbdn`, Mumbai). Owner: Hemang Dwivedi; repo on Himanshu-1-1. US spelling. Times in IST. The claude.ai board artifact is retired; this is the only board.

## Stack
- `site/index.html`: static page, no build. supabase-js 2.119.0 vendored in `site/vendor/` (UMD, MIT). Glass UI in TLS colors (coral #E84040, royal #2B6FD4, bright #3AACF0, crimson #8B2252); P1 cards breathe; reduced motion respected.
- Auth: one shared Supabase user `taskboard@techtranspire.com`; the team passcode is its password. RLS on `tasks` and `board_meta` allows only that user (`supabase/schema.sql`). Public sign-up is off.
- `scripts/*.mjs`: Node 22 standard library only.

## Commands
- Build an intake: `node scripts/make_snapshot.mjs docs.json tasks.sealed.json "Dec 3, 6:07 PM IST"` (docs.json = candidate tasks, `{id, data}` or plain objects).
- Apply locally: `SUPABASE_URL=https://vgiwspfufdsggceiwbdn.supabase.co SUPABASE_SERVICE_KEY=... MAIL_KEY="$(cat key.pem)" node scripts/ingest.mjs tasks.sealed.json` (`FORCE=1` to re-apply).
- Syntax check: `node --check scripts/*.mjs`.

## Hard constraints
- Never commit task data in plaintext on any branch. Intake travels only as `tasks.sealed.json` on the orphan `tasks-snapshot` branch, force-pushed as a single commit.
- Never put the passcode, `MAIL_KEY` or the Supabase secret key (`sb_secret_…`) in the repo, a commit message or a chat. Only the publishable key may appear in `site/`.
- The page renders every value with textContent or escaping; links must be https.
- Deleting a task sets status `deleted` (soft delete) so the intake never re-adds it. Keep that.
- Keep `make_snapshot.mjs`, `ingest.mjs` COLS and `site/index.html` FIELDS in step with `supabase/schema.sql`.
