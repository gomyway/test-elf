#!/bin/sh
# Copy the agent's session out: OpenClaw's own trajectory export plus the raw SQLite stores.
export HOME=/app SQLITE_TMPDIR=/tmp TMPDIR=/tmp
mkdir -p /tmp/export && cd /tmp/export
openclaw sessions --json > sessions.json 2>&1
for k in $(node -e 'const j=JSON.parse(require("fs").readFileSync("sessions.json","utf8"));const a=Array.isArray(j)?j:(j.sessions||[]);for(const s of a)console.log(s.key||s.sessionKey||"")' 2>/dev/null); do
  openclaw sessions export-trajectory --session-key "$k" --output "traj-$(echo $k | tr ':/' '__')" --json > "export-$(echo $k | tr ':/' '__').json" 2>&1; done
cp /tmp/gw.log /tmp/work/engine.txt /tmp/export/ 2>/dev/null
cp -r /app/.openclaw/agents /app/.openclaw/state /tmp/export/ 2>&1 | tail -3; tar czf /app/export.tgz -C /tmp export 2>&1 | tail -3; ls -la /app/export.tgz; tar tzf /app/export.tgz | wc -l
