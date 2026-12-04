# Google sign-in — OAuth client (set up 2026-12-04)

| Item | Value |
|---|---|
| Google Cloud project | `stebritra` (number 755896772880), separate from other projects |
| Consent screen | App name Stebritra, External, published (scopes `openid email profile` only, no verification needed) |
| App domain | home `https://stebritra.com/`, privacy `https://stebritra.com/privacy/`, terms `https://stebritra.com/terms/`; authorized domain `stebritra.com` |
| Client | Web application `stebritra web`, id `755896772880-oi3uif751p64k49503vtiuta6ek00ugu.apps.googleusercontent.com` |
| JavaScript origin | `https://app.stebritra.com` |
| Redirect URI | `https://app.stebritra.com/api/auth/google/callback` |
| Secrets | `/root/secrets/stebritra/google-oauth-client.json` (downloaded JSON) and `google.env` (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URL`), both 600 |

The API enables Google sign-in only when all three `GOOGLE_*` variables are set. The production
service loads `google.env` together with the other env files.
