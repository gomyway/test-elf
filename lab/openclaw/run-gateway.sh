#!/usr/bin/env bash
# Starts the OpenClaw Gateway for the lab (run as root in the guest).
# State lives in /srv/oc-state (uid 1000). The container gets only placeholders
# for the model key; the real key stays with the model proxy outside it.
set -euo pipefail
IMAGE=test-elf-openclaw:2026.12.17
STATE=/srv/oc-state
install -d -o 1000 -g 1000 "$STATE"
[ -f /etc/test-elf-lab/gateway-token ] || { install -d -m 0700 /etc/test-elf-lab; head -c 24 /dev/urandom | base64 | tr -d '/+=' > /etc/test-elf-lab/gateway-token; }
TOKEN=$(cat /etc/test-elf-lab/gateway-token)
COMMON=(-u 1000:1000 --cap-drop ALL --security-opt no-new-privileges
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined
  -v "$STATE":/home/node/.openclaw
  -v /etc/test-elf-publish/deploy_key:/run/test-elf/deploy_key:ro
  -e HOME=/home/node -e OPENCLAW_GATEWAY_TOKEN="$TOKEN"
  -e ANTHROPIC_API_KEY=placeholder-held-by-proxy
  -e TEST_ELF_WORKSPACE=/home/node/.openclaw/elf-ws
  -e TEST_ELF_MODEL_PROVIDER=anthropic -e TEST_ELF_MODEL_BASE_URL=http://172.17.0.1:8090
  -e TEST_ELF_MODEL_NAME=claude-sonnet-5-6 -e TEST_ELF_MODEL_API_KEY=placeholder-held-by-proxy
  -e TEST_ELF_GITHUB_KEY_FILE=/run/test-elf/deploy_key
  -e TEST_ELF_GIT_NAME="${TEST_ELF_GIT_NAME:-Test Elf}" -e TEST_ELF_GIT_EMAIL="${TEST_ELF_GIT_EMAIL:-test-elf@users.noreply.github.com}")
oc() { docker run --rm "${COMMON[@]}" --entrypoint openclaw "$IMAGE" "$@"; }
if [ ! -f "$STATE/openclaw.json" ]; then
  oc onboard --non-interactive --accept-risk --skip-health --mode local \
    --auth-choice apiKey --anthropic-api-key placeholder-held-by-proxy \
    --gateway-auth token --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN \
    --skip-channels --no-install-daemon
fi
docker rm -f openclaw-gateway >/dev/null 2>&1 || true
docker run -d --name openclaw-gateway --restart unless-stopped "${COMMON[@]}" -p 18789:18789 \
  --entrypoint openclaw "$IMAGE" gateway --bind lan --port 18789
