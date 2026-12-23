#!/bin/sh
for p in $(pgrep -f "[c]hain6.sh") $(pgrep -f "[a]gent-cases elf1"); do kill $p; done
sleep 2; openshell sandbox exec -n elf1 --no-tty -- sh /tmp/stop-agent-turn.sh
