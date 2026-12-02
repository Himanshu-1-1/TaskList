# TaskList — True Lean team board

The team's work board (replaces Jira for TLS Tasks, Quick Tasks and Candidate) on GitHub Pages, data in Supabase (project `vgiwspfufdsggceiwbdn`, Mumbai, free plan). Owner and admin: Hemang Dwivedi; repo on Himanshu-1-1. Members: Hemang, Mack, Himanshu, Shruti, Bilal. US spelling. Times in IST.

## Stack
- `site/index.html`: static page, no build. supabase-js 2.119.0 vendored in `site/vendor/` (UMD, MIT). Light theme by default (`html.light`), dark glass theme behind the header toggle; TLS colors (coral #E84040, royal #2B6FD4, bright #3AACF0, crimson #8B2252); Highest-priority open cards breathe; reduced motion respected.
- Database: `supabase/schema.sql` (old `tasks` table, kept read-only history of the first board) then `supabase/schema_v2.sql` (spaces, statuses, work_types, items, comments, attachments, links, events, people). Run in the Supabase SQL editor; both are re-runnable.
- Auth: one Supabase login per person, created by an admin (Authentication > Users > Add user, Auto confirm). Public sign-up is off. A new login links to its `people` row by email, else by the first word of the email matching `people.name_key`. First sign-in forces a personal password (`user_metadata.pw_set`). RLS: only people with role admin/member read or write; nobody can hard-delete items (soft delete via `deleted_at`).
- History: triggers write `events` for every field change with the acting person. Service-role writes say where they came from with the `x-tl-source` header (`jira`, `feed`).
- Ranks: fractional base-62 keys, `scripts/rank.mjs` (same functions inline in `site/index.html`).
- `scripts/*.mjs`: Node 22 standard library only.

## Workflows
- `publish.yml`: deploys `site/` on push to main (push does not auto-trigger here; dispatch it).
- `jira-import.yml`: one-time, re-runnable Jira import (`JIRA_API_TOKEN`, `SUPABASE_SERVICE_KEY` secrets). Items rewrite only when Jira changed them; board ranks and deletions are kept.
- Views per space: Summary, Board (grouping, folded done columns), List, Calendar, Timeline; cross-space filter list with saved filters (`filters`, `filter_stars`; seed in `supabase/seed_filters.sql`).
- `ingest.yml`: hourly; applies the team's daily feed (`tasks-snapshot` branch, sealed) as new TLS Tasks items, each assigned to the team member the intake names (`assignee`: hemang, mack, himanshu, shruti, bilal). The daily scheduled task "Team task feed daily refresh" builds that intake.
- "For you" in the sidebar is each signed-in person's page: their open items across all spaces, grouped by source (feed `fields.Source`, Jira import, added on the board).
- Dispatch: `gh api -X POST repos/Himanshu-1-1/tasklist/actions/workflows/<file>/dispatches -f ref=main`.

## Commands
- Build a feed intake: `node scripts/make_snapshot.mjs docs.json tasks.sealed.json "Dec 3, 6:07 PM IST"`.
- Syntax check: `node --check scripts/*.mjs`.

## Hard constraints
- Never commit task data in plaintext on any branch. The feed travels only as `tasks.sealed.json` on the orphan `tasks-snapshot` branch, force-pushed as a single commit.
- Never put a password, `MAIL_KEY`, `JIRA_API_TOKEN` or the Supabase secret key (`sb_secret_…`) in the repo, a commit message or a chat. Only the publishable key may appear in `site/`.
- The page renders every value with escaping; only https links become anchors.
- Deleting sets `deleted_at` (soft delete) so the feed and the import never re-add it. Keep that.
- Keep `jira_import.mjs`, `ingest.mjs` and `site/index.html` (`ITEM_COLS`) in step with `supabase/schema_v2.sql`.
- Never use Atlassian names, logos or UI assets in the product; the board is our own design.
