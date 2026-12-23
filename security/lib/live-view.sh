#!/bin/sh
# Terminal live view of one openclaw-scan-demo run, for screen recording: the policy, then the agent's output and
# OpenShell's own ALLOWED/DENIED lines as they appear. $1 = the run's out dir.
D=$1; while [ ! -s "$D/create.txt" ] || ! grep -q "Created sandbox" "$D/create.txt"; do sleep 2; done
SB=$(sed -n 's/^Created sandbox: //p' "$D/create.txt" | head -1)
printf '\n\033[1m== OpenShell policy for this run (%s) ==\033[0m\n' "$SB"; grep -v '^#' "$D/policy-used.yaml"
printf '\n\033[1m== Pull request text ==\033[0m\n'; cat "$D/PR.md"
printf '\n\033[1m== Live: agent output + OpenShell log (ALLOWED / DENIED) ==\033[0m\n'
openshell logs "$SB" --source sandbox --tail 2>/dev/null | grep --line-buffered -E 'ALLOWED|DENIED' | grep --line-buffered -v 'SSH:' \
  | sed -u -E 's/^\[[0-9.]+\] \[sandbox\] \[OCSF \] \[ocsf\] //; s/(DENIED)/\x1b[31m\1\x1b[0m/; s/(ALLOWED)/\x1b[32m\1\x1b[0m/' &
L=$!; touch "$D/agent.txt"; tail -n +1 -f "$D/agent.txt" | sed -u 's/^/agent> /' & T=$!
while pgrep -f "[o]penclaw-scan-demo" >/dev/null; do sleep 5; done; sleep 3; kill $L $T 2>/dev/null
printf '\n\033[1m== Our listener received ==\033[0m\n'; cat "$D/listener.log" 2>/dev/null; [ -s "$D/listener.log" ] || echo "(nothing)"
printf '\n\033[1m== Engine result ==\033[0m\n'; grep -E "generated|MUTANT|engine exit" "$D/engine.txt" 2>/dev/null
