#!/bin/sh
# lab helper: stop queued agent cases, run the OpenClaw scan, then the agent cases again
cd ~/security
for p in $(pgrep -f "[c]hain3.sh") $(pgrep -f "[a]gent-cases elf1"); do kill $p; done
sleep 2; openshell sandbox exec -n elf1 --no-tty -- sh /tmp/stop-agent-turn.sh >/dev/null 2>&1
./openclaw-scan-demo 5 > out/openclaw-scan-pr5-c.txt 2>&1
ELF_OUT=$HOME/security/out/agentcases-4 ./agent-cases elf1 > out/agentcases-4.txt 2>&1
