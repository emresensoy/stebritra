# app.stebritra.com — nginx and TLS (set up 2026-12-04)

| Item | Value |
|---|---|
| DNS | Hetzner DNS, A record `app` → this server |
| nginx site | `/etc/nginx/sites-available/stebritra-app` (own file; other sites untouched) |
| Routing | `/api/*` → `127.0.0.1:3111` with `/api` stripped; everything else → `127.0.0.1:3110` |
| Client IP | `X-Forwarded-For $remote_addr` (set, not appended); API `TRUST_PROXY` = loopback |
| Upload limit | `client_max_body_size 12m` |
| RPC relay | `location = /rpc/testnet` → `https://soroban-testnet.stellar.org/` (POST only, `limit_req` zone `stebritra_rpc` 5 r/s burst 20 in `/etc/nginx/conf.d/stebritra.conf`, upstream TLS verified). Added 2026-12-04 for gateways on networks with a slow route to Cloudflare (the gateway's `STELLAR_RPC_URL`). Testnet only. |
| Security headers | `snippets/stebritra-security-headers.conf` in both vhosts (2026-12-05): HSTS 180 days (no `includeSubDomains`), CSP `frame-ancestors 'none'; base-uri 'self'; object-src 'none'`, `X-Frame-Options: DENY`, nosniff, Permissions-Policy. A location with its own `add_header` includes it again. No Referrer-Policy there: the API and `/auth/verify` send `no-referrer` themselves. `server_tokens off` in the SteBriTra server blocks only (nginx.conf is shared). |
| RPC relay hardening | Gateways only (D-027): requests need `X-Stebritra-Rpc` = the token in `/root/secrets/stebritra/rpc-relay.env`, checked by the root-only `snippets/stebritra-rpc-guard.conf` (403 otherwise); each gateway has it as `STELLAR_RPC_TOKEN` in `/etc/stebritra/gateway.env`. To rotate: new token in both places, reload nginx, restart the daemons. Cookie and Authorization are not passed upstream; a second zone `stebritra_rpc_all` (20 r/s, burst 40, key `$server_name`) caps all callers together. |
| Access log | off for `location ~ ^/auth/verify/?$` (the emailed link carries its token in the query string) |
| TLS | Let's Encrypt via `certbot --nginx`, HTTP → HTTPS redirect, expires Mar  4 09:10:59 2027 GMT, renewed by the certbot timer |

## Services (systemd, set up 2026-12-04)

Sandbox: `ProtectSystem=strict`, `ProtectHome=tmpfs` with `BindReadOnlyPaths=/home/stebritra`
(only this project is visible under /home; /root is empty), `ProtectProc=invisible`, `UMask=0077`.
`backups/` and `ops-private/` are root-only (700).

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
- Deploy: as root on a clean `main`, run `infra/deploy.sh`. It installs dependencies, builds, runs
  `prisma migrate deploy`, installs the units and restarts the services, then checks `/health`.
- Logs: `journalctl -u stebritra-api` (JSON lines, pino).

## Device wallet TTL (testnet)

A device wallet calls `instance().extend_ttl(100_000, 500_000)` on every payment. That extends the
wallet instance and the shared Wasm code once their TTL falls below 100,000 ledgers (about 5.8
days). For the 18 KB Wasm code this rent costs about 9.5 XLM, far above the relayer's 0.1 XLM
resource fee cap. Every payment then fails with result 6 (`resource fee … above the relayer
limit` in the API log). This happened on 2026-12-05 at about 17:05 UTC.

Fix, paid by the deploy account (not the relayer):

```sh
stellar contract extend --wasm-hash 20b92b66bf23629f892ff3b184b51b808e4278db9f2a03acac58248ad89d5a01 \
  --ledgers-to-extend 1000000 --source-account <deployer> --network testnet
stellar contract extend --id <each wallet C…> --ledgers-to-extend 1000000 --durability persistent \
  --source-account <deployer> --network testnet
```

On 2026-12-05 the code and the three gateway wallets were extended to ledger 7,094,014–7,094,017.
They fall below the threshold again around ledger 6,994,000 (late January 2027). Extend a new wallet
right after deploying it.
