# app.stebritra.com — nginx and TLS (set up 2026-12-04)

| Item | Value |
|---|---|
| DNS | Hetzner DNS, A record `app` → SERVER_IP |
| nginx site | `/etc/nginx/sites-available/stebritra-app` (own file; other sites untouched) |
| Routing | `/api/*` → `127.0.0.1:3111` with `/api` stripped; everything else → `127.0.0.1:3110` |
| Client IP | `X-Forwarded-For $remote_addr` (set, not appended); API `TRUST_PROXY` = loopback |
| Upload limit | `client_max_body_size 12m` |
| Access log | off for `location ~ ^/auth/verify/?$` (the emailed link carries its token in the query string) |
| TLS | Let's Encrypt via `certbot --nginx`, HTTP → HTTPS redirect, expires Mar  4 09:10:59 2027 GMT, renewed by the certbot timer |

## Services (systemd, set up 2026-12-04)

| Unit | Runs | Port |
|---|---|---|
| `stebritra-api` | `apps/api/dist/main.js` | 127.0.0.1:3111 |
| `stebritra-worker` | `apps/api/dist/worker.js` (email outbox, pg-boss) | — |
| `stebritra-web` | `next start` in `apps/web` | 127.0.0.1:3110 |

- Unit files: `infra/systemd/`, installed to `/etc/systemd/system/` by `infra/deploy.sh`.
- All three run as the system user `stebritra` (no shell, no home) with systemd hardening
  (`ProtectSystem=strict`, `ProtectHome=read-only`, no capabilities).
- Non-secret settings: `infra/systemd/stebritra.env`. Secrets: `EnvironmentFile=` from
  `/root/secrets/stebritra/` (`db.env` for all; `google.env` and `stellar.env` for the API; `smtp.env` for the worker).
- Wallet KEK: `LoadCredential=wallet-kek:/root/secrets/stebritra/wallet-kek`. The file on disk stays
  root-only; the API reads its per-service copy at `$CREDENTIALS_DIRECTORY/wallet-kek`. The worker
  never loads the KEK.
- Deploy: as root on a clean `main`, run `infra/deploy.sh`. It installs dependencies, builds, runs
  `prisma migrate deploy`, installs the units and restarts the services, then checks `/health`.
- Logs: `journalctl -u stebritra-api` (JSON lines, pino).
