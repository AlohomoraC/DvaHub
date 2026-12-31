#!/usr/bin/env bash
set -euo pipefail

REMOTE_HOST="${1:-${DVA_DEPLOY_HOST:-}}"
if [ -z "${REMOTE_HOST}" ]; then
  echo "Usage: ./deploy/hh-server/deploy.sh <ssh-host-or-alias> [remote-dir]" >&2
  exit 1
fi
REMOTE_DIR="${2:-/srv/dva}"

echo "[deploy] Syncing source to ${REMOTE_HOST}:${REMOTE_DIR}/app ..."
ssh -o ConnectTimeout=12 "${REMOTE_HOST}" "mkdir -p ${REMOTE_DIR}/app ${REMOTE_DIR}/data"
rsync -rlptgoDzL --delete \
  --exclude 'node_modules' \
  --exclude 'dist' \
  --exclude '*.tsbuildinfo' \
  --exclude '.git' \
  --exclude '.dva' \
  --exclude '.env' \
  --exclude 'docker-compose.override.yml' \
  --exclude '*.local.yaml' \
  --exclude '*.sqlite*' \
  ./ "${REMOTE_HOST}:${REMOTE_DIR}/app/"

echo "[deploy] Building and starting dva-hub container on ${REMOTE_HOST} ..."
ssh -o ConnectTimeout=12 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 "${REMOTE_HOST}" "cd ${REMOTE_DIR}/app/deploy/hh-server && docker compose up -d --build"
echo "[deploy] Done! Container dva-hub is up on ${REMOTE_HOST}."
