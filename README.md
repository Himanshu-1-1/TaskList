# Himanshu's Task Board

Read-only, passcode-locked copy of Himanshu Pratap Singh's task board for True Lean Solutions / Tech Transpire, published on GitHub Pages: https://himanshu-1-1.github.io/TaskList/

The live, editable board is the claude.ai artifact https://claude.ai/artifact/KCbWMN818xcaoKaLBsCo4M. Tasks are moved, ticked and edited there; this site mirrors it.

## How it updates
1. The daily Claude refresh (6:07 PM IST) re-ranks the board, exports its tasks, and runs `scripts/make_snapshot.mjs`, which keeps only the fields the page shows and seals them with `scripts/seal_key.pub.pem`.
2. It force-pushes `tasks.sealed.json` as the only file on the orphan `tasks-snapshot` branch. Nothing readable is ever on a branch.
3. `.github/workflows/publish.yml` runs on every push to `main`, hourly, and by hand. It opens the sealed file with the `MAIL_KEY` secret, re-locks it with the team passcode (`DASH_PASSCODE`, PBKDF2-SHA256 600,000 iterations, AES-256-GCM) into `data.lock.json`, and deploys `site/`. Hourly runs skip the deploy when nothing changed.

## One-time setup (repo owner)
- Settings → Pages → Source: **GitHub Actions**.
- Settings → Secrets and variables → Actions:
  - `DASH_PASSCODE`: the team passcode, at least 16 characters.
  - `MAIL_KEY`: the RSA private key generated for TaskList on Dec 3, 2026 (it matches `scripts/seal_key.pub.pem`; kept in Hemang's password manager, separate from the campaign dashboard's key).

Without both secrets the workflow fails and nothing is published.
