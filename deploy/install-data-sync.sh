#!/usr/bin/env bash
# Install only after deploying the module/config and completing CMEMS login.
set -euo pipefail
project_dir=/opt/ocean-workbench/data-sync/current
test "$(id -un)" = ubuntu || { echo 'Run as ubuntu, not root.' >&2; exit 1; }
cd "$project_dir"
test -f config/data-sync.json
test -x .venv/bin/python
.venv/bin/python -m pip install -r data_processing/requirements-sync.txt
# Login is interactive and must be performed separately by the account holder.
# An EnvironmentFile may also be supplied as described in data_processing/docs/DATA_SYNC.md.
sudo -n install -d -o ubuntu -g ubuntu -m 750 /opt/ocean-workbench/data
sudo -n install -d -o ubuntu -g ubuntu -m 750 /opt/ocean-workbench/data/cmems
sudo -n install -d -o ubuntu -g ubuntu -m 755 /opt/ocean-workbench/analysis-cache
sudo -n install -d -o root -g root -m 750 /etc/ocean-workbench
sudo -n install -m 644 deploy/ocean-data-sync.service /etc/systemd/system/ocean-data-sync.service
sudo -n install -m 644 deploy/ocean-data-sync.timer /etc/systemd/system/ocean-data-sync.timer
sudo -n install -m 644 deploy/ocean-analysis-bootstrap.service /etc/systemd/system/ocean-analysis-bootstrap.service
sudo -n install -m 644 deploy/ocean-history-backfill.service /etc/systemd/system/ocean-history-backfill.service
sudo -n systemd-analyze verify /etc/systemd/system/ocean-data-sync.service /etc/systemd/system/ocean-data-sync.timer
sudo -n systemctl daemon-reload
sudo -n systemctl enable --now ocean-data-sync.timer
sudo -n systemctl list-timers ocean-data-sync.timer --no-pager
