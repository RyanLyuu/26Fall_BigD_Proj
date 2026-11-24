#!/usr/bin/env bash
# Activate an uploaded Agent release. Nginx and the API key are managed separately.
set -euo pipefail

agent_root=/opt/ocean-workbench/ocean-agent
env_file=/etc/ocean-workbench/ocean-agent.env
unit=ocean-agent.service

if [[ $# != 1 ]]; then
    echo "Usage: bash $0 /opt/ocean-workbench/ocean-agent/releases/<version>" >&2
    exit 2
fi
if [[ $(id -un) != ubuntu ]]; then
    echo 'Run as ubuntu after authenticating with sudo -v.' >&2
    exit 2
fi
release_dir=$(realpath -e -- "$1")
case "$release_dir" in
    "$agent_root"/releases/*) ;;
    *) echo "Expected a release below $agent_root/releases/." >&2; exit 2 ;;
esac

if [[ $(sudo -n stat -c '%a %u %g' -- "$env_file") != '600 0 0' ]] || ! sudo -n test -s "$env_file"; then
    echo "Provision a non-empty root-owned $env_file with mode 600 first." >&2
    exit 2
fi
if [[ ! -w $agent_root ]]; then
    echo "$agent_root must be writable by ubuntu." >&2
    exit 2
fi
if [[ -e $agent_root/current && ! -L $agent_root/current ]]; then
    echo "$agent_root/current must be a symbolic link." >&2
    exit 2
fi
previous_release=$(readlink -- "$agent_root/current" || true)
if [[ -n $previous_release && $(realpath -m -- "$agent_root/current") == "$release_dir" ]]; then
    echo 'Upload a new version directory instead of rebuilding the active virtual environment.' >&2
    exit 2
fi

cd "$release_dir"
test -s ocean_agent/api.py
test -s ocean_agent/requirements.txt
test -s "deploy/$unit"
python3 -m venv .venv
.venv/bin/python -m pip install -r ocean_agent/requirements.txt
.venv/bin/python -m pip check

sudo -n install -m 644 "deploy/$unit" "/etc/systemd/system/$unit"
sudo -n systemctl daemon-reload
ln -sfnT -- "$release_dir" "$agent_root/current"

if sudo -n systemctl restart "$unit" && curl --fail --silent --show-error \
    --connect-timeout 2 --max-time 3 --retry 8 --retry-delay 1 --retry-connrefused \
    http://127.0.0.1:8010/healthz; then
    printf '\n'
    sudo -n systemctl enable "$unit"
else
    echo "Agent health check failed; inspect sudo journalctl -u $unit." >&2
    if [[ -n $previous_release ]]; then
        ln -sfnT -- "$previous_release" "$agent_root/current"
        sudo -n systemctl restart "$unit" || true
    else
        sudo -n systemctl stop "$unit" || true
        rm -- "$agent_root/current"
    fi
    exit 1
fi
