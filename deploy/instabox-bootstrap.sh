#!/usr/bin/env bash
# Bootstrap Deckhand on an InstaBox machine (or any Debian box with systemd + node).
# Run from the repo root:  cd /data/deckhand && bash deploy/instabox-bootstrap.sh
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

if [ ! -f "$DIR/deckhand.env" ]; then
  echo "✗ $DIR/deckhand.env is missing — copy deploy/deckhand.env.example and set DECKHAND_TOKEN" >&2
  exit 1
fi

chmod 600 "$DIR/deckhand.env"
sudo -n install -m 644 "$DIR/deploy/deckhand.service" /etc/systemd/system/deckhand.service
sudo -n systemctl daemon-reload
sudo -n systemctl enable --now deckhand
sleep 1
echo "deckhand: $(systemctl is-active deckhand)"
curl -fsS -m 10 http://127.0.0.1:8787/healthz >/dev/null && echo "✓ healthz ok on 127.0.0.1:8787"
