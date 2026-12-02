# Himanshu's Task Board

Editable task board for Himanshu Pratap Singh (True Lean Solutions / Tech Transpire), on GitHub Pages with a Supabase database: https://himanshu-1-1.github.io/TaskList/

Everyone opens it with the team passcode, which is the password of one shared Supabase login (`taskboard@techtranspire.com`). Cards can be dragged between To do, In progress, Blocked and Done, reordered, ticked, edited, added and deleted; changes save at once and show live for everyone signed in.

## How tasks arrive
1. The daily Claude refresh (6:07 PM IST) gathers new work for Himanshu from Fireflies, Jira, Chief of Staff and Telegram, checks contacts against Zoho, and seals the candidates with `scripts/make_snapshot.mjs` (TaskList's public key, `scripts/seal_key.pub.pem`).
2. It force-pushes `tasks.sealed.json` as the only file on the orphan `tasks-snapshot` branch and dispatches `ingest.yml`.
3. `ingest.yml` (also hourly) opens the intake with `MAIL_KEY` and runs `scripts/ingest.mjs` with `SUPABASE_SERVICE_KEY`: it adds tasks whose IDs and titles are not already on the board (deleted ones included), closes Jira tasks finished in Jira, keeps Jira due dates in step, then re-ranks every open task by rule (due in 7 days or overdue up to 30 days = P1, within 21 days = P2, later = P3; undated tasks keep their priority; order inside each column by priority, due date, raised date). Each intake is applied once.

## Setup (done Dec 3, 2026)
- Supabase project `tasklist` (Mumbai), schema in `supabase/schema.sql`, row-level security limited to the shared login, public sign-up off.
- GitHub Pages source: GitHub Actions. Secrets: `MAIL_KEY` (TaskList private key), `SUPABASE_SERVICE_KEY` (Supabase secret key). `DASH_PASSCODE` is no longer used.
- The page carries only the Supabase URL and publishable key, which are designed to be public; `publish.yml` refuses to deploy if a secret key appears in `site/`.
