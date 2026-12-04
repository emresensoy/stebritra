# app.stebritra.com — nginx and TLS (set up 2026-12-04)

| Item | Value |
|---|---|
| DNS | Hetzner DNS, A record `app` → SERVER_IP |
| nginx site | `/etc/nginx/sites-available/stebritra-app` (own file; other sites untouched) |
| Routing | `/api/*` → `127.0.0.1:3111` with `/api` stripped; everything else → `127.0.0.1:3110` |
| Client IP | `X-Forwarded-For $remote_addr` (set, not appended); API `TRUST_PROXY` = loopback |
| Upload limit | `client_max_body_size 12m` |
| TLS | Let's Encrypt via `certbot --nginx`, HTTP → HTTPS redirect, expires Mar  4 09:10:59 2027 GMT, renewed by the certbot timer |
