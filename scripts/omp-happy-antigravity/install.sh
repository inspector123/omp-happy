#!/bin/bash
# Install the omp-happy Antigravity web bridge as a systemd user unit.
# Repo source of ~/.config/systemd/user/omp-happy-antigravity.service.
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p ~/.config/systemd/user
ln -sfn "$PWD/omp-happy-antigravity.service" ~/.config/systemd/user/omp-happy-antigravity.service
systemctl --user daemon-reload
systemctl --user enable --now omp-happy-antigravity.service
echo "Installed. Check with: systemctl --user status omp-happy-antigravity.service"
