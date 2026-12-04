#!/usr/bin/env bash
# Build the main checkout and (re)start the app.stebritra.com services (architecture §12, D-011).
# Run as root on the server from a clean `main`: infra/deploy.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
UNITS=(stebritra-api stebritra-worker stebritra-web)
export PATH=$ROOT/.tools/bin:/opt/node-24/bin:$PATH
export NEXT_TELEMETRY_DISABLED=1

cd "$ROOT"
if [[ $(git rev-parse --abbrev-ref HEAD) != main ]]; then
  echo "deploy: not on main" >&2
  exit 1
fi
if [[ -n $(git status --porcelain --untracked-files=no) ]]; then
  echo "deploy: uncommitted changes in tracked files" >&2
  exit 1
fi

pnpm install --frozen-lockfile
pnpm -r build

# Migrations run once here, never at service start.
(cd apps/api && set -a && . /root/secrets/stebritra/db.env && set +a && pnpm exec prisma migrate deploy)

# Next's runtime cache must be writable by the service user (ReadWritePaths in the unit).
mkdir -p apps/web/.next/cache
chown -R stebritra:stebritra apps/web/.next/cache

install -m 644 infra/systemd/stebritra-*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --quiet "${UNITS[@]}"
systemctl restart "${UNITS[@]}"

sleep 3
systemctl --no-pager --lines=0 status "${UNITS[@]}" | grep -E '●|Active:'
curl -fsS -m 5 http://127.0.0.1:3111/health && echo
curl -fsS -m 5 -o /dev/null -w 'web %{http_code}\n' http://127.0.0.1:3110/
echo "deploy: $(git rev-parse --short HEAD) running"
