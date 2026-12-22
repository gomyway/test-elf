#!/usr/bin/env bash
# One-step setup of the Test Elf skill on an OpenClaw Gateway host.
# Run after `openclaw skills install git:gomyway/test-elf@main`.
# Builds the skill, makes every command except `test-elf list` and
# `test-elf scan` ask for approval, and runs an offline self-check.
#   bash scripts/setup-openclaw.sh [skill dir]   (default ~/.openclaw/workspace/skills/test-elf)
set -euo pipefail
SKILL=$(cd "${1:-$HOME/.openclaw/workspace/skills/test-elf}" && pwd)
step(){ printf '\n== %s\n' "$*"; }

step "checks"
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)' || { echo "Node 22+ needed"; exit 1; }
command -v bwrap >/dev/null || { echo "bubblewrap (bwrap) needed: pull request code runs inside it"; exit 1; }
command -v openclaw >/dev/null || { echo "openclaw CLI not found"; exit 1; }

step "build ($SKILL)"
cd "$SKILL"
npm ci --include=dev --no-audit --no-fund
npm run build

step "approvals: list and scan run freely, publish asks"
policy=$(mktemp --suffix=.json5)
sed "s#/home/node/.openclaw/workspace/skills/test-elf#$SKILL#" lab/openclaw/exec-approvals.json5 > "$policy"
openclaw config set tools.exec.mode ask
openclaw approvals set --file "$policy"
rm -f "$policy"

step "offline self-check (canned model answers, labelled mocked)"
d=$(mktemp -d)
bash scripts/fixture-repo.sh "$d/repo" >/dev/null
bin/test-elf run --root "$d/repo" --base HEAD~1 --mock fixtures/mock/generate-responses.json | grep -E "generated, .* verified"
rm -rf "$d"

cat <<MSG

Done. Set the model variables (README, "Model provider") and, for publishing,
TEST_ELF_GITHUB_KEY_FILE in the Gateway's environment, then ask in chat:
  Test Elf check: look at the open pull requests in owner/name, pick which to
  check and say why, scan them, tell me briefly what is worth reporting, and
  ask me before publishing anything.
MSG
