# MediaTech Billing — Automated Git & GitHub Workflow Policy

Always follow this official Git synchronization policy when working in the MediaTech Billing repository (`https://github.com/ahmadazkymuzaki/mediatechbilling.git`):

## 1. Automatic Milestone Commit & Push
After completing a full user task or implementation milestone (never on every small file edit and never while changes are incomplete or failing verification):
1. Run `git status` and review all modified and untracked files.
2. Verify zero sensitive or excluded files are staged:
   - Never stage `.env*` (except `.env.example`), `settings.json`, `config/superadmin.txt`, SQLite databases (`data/`, `*.db*`, `*.sqlite*`), backups (`backups/`), Firebase Service Accounts (`fcm/`, `*firebase-adminsdk*.json`, `*service-account*.json`), Android signing keystores (`*.jks`, `*.keystore`, `signing.properties`), private keys (`*.pem`, `*.key`), logs (`logs/`), customer uploads (`private_uploads/`, `public/uploads/`, `ZTE/uploads/`), WhatsApp sessions (`whatsapp-session/`), or built `.apk`/`.zip` archives unless explicitly requested.
   - Never delete local files merely because they are listed in `.gitignore` (use `git rm --cached` if a sensitive file was ever staged).
3. Run the verification/tests appropriate for the completed work.
4. Create a non-empty commit using Conventional Commits (`feat: ...`, `fix: ...`, `ui: ...`, `refactor: ...`, `chore: ...`).
5. Push cleanly to the active branch (`main`, or a feature branch for large multi-stage changes):
   - When `GIT_SSL_CAINFO` is set on Windows, include `-c http.sslBackend=openssl` so Git uses OpenSSL with the sanctioned CA bundle (never disable TLS verification with `sslVerify=false`).
   - Never force push (`--force` / `--force-with-lease`), never rewrite published commits, and never change `remote.origin.url` without explicit user approval.
   - If a merge conflict or non-fast-forward state is detected, stop immediately and explain the conflict to the user.
   - If Git CLI / Git Credential Manager authentication is missing or expired, report it clearly and provide official `gh auth login` or `git credential-manager github login` instructions (never ask for raw GitHub passwords or scrape browser cookies).
6. Report the commit hash, branch, and push status in the final summary.
