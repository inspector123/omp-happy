#!/bin/bash
# Install the omp-happy herdr service: a systemd user unit that keeps a
# headless `herdr server` running so the omp-happy daemon can spawn phone
# sessions in herdr panes instead of falling back to tmux.
# Repo source of ~/.config/systemd/user/omp-herdr.service.
set -euo pipefail

if [ "$(systemctl --user is-active omp-herdr.service 2>/dev/null || true)" = "active" ]; then
    echo "omp-herdr.service is already active"
    exit 0
fi

# A herdr server left running outside systemd would hold the socket path and
# the unit could not bind it. Stop it first (its panes die with it).
if pgrep -u "$(id -u)" -f '(^|/)herdr server$' >/dev/null; then
    echo "Stopping existing herdr server..."
    herdr server stop 2>/dev/null || pkill -u "$(id -u)" -f '(^|/)herdr server$' || true
    sleep 1
fi

mkdir -p ~/.config/systemd/user
ln -sfn "$PWD/omp-herdr.service" ~/.config/systemd/user/omp-herdr.service
systemctl --user daemon-reload
systemctl --user enable --now omp-herdr.service
echo "Installed. Check with: systemctl --user status omp-herdr.service"
