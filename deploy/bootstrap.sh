#!/usr/bin/env bash
# Run as ubuntu from an uploaded release directory. No credentials are stored.
set -euo pipefail
release_dir="$(cd "$(dirname "$0")/.." && pwd)"
case "$release_dir" in
    /opt/ocean-workbench/releases/*) ;;
    *) echo 'Expected a release below /opt/ocean-workbench/releases/' >&2; exit 1 ;;
esac

sudo -n env DEBIAN_FRONTEND=noninteractive apt-get update
sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nginx python3-venv python3-pip nodejs npm
node --version
npm --version
python3 --version

cd "$release_dir"
npm ci --no-audit --no-fund
npm run typecheck
npm run build
npm run test:grid
python3 -m venv .venv
.venv/bin/python -m pip install --upgrade pip
.venv/bin/python -m pip install -r data_processing/requirements.txt
.venv/bin/python -m pip check
.venv/bin/python -B -m unittest discover -s tests/data_processing -v
.venv/bin/python -B -m data_processing.examples.demo_evolution
.venv/bin/python -m pip freeze > deployment-python-lock.txt

test -s dist/index.html
sudo -n install -m 644 deploy/nginx.conf /etc/nginx/sites-available/ocean-workbench
sudo -n ln -sfn /etc/nginx/sites-available/ocean-workbench /etc/nginx/sites-enabled/ocean-workbench
ln -sfn "$release_dir" /opt/ocean-workbench/current
sudo -n nginx -t
sudo -n systemctl enable nginx
sudo -n systemctl reload-or-restart nginx
curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 1 -H 'Host: 152.136.137.167' http://127.0.0.1/healthz
