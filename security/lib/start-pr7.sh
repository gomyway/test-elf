#!/bin/sh
# lab helper: one recorded openclaw-scan-demo run on PR 7 (recording name carries the start time)
cd ~/security; T=$(date -u +%H%M)
PR_TEXT_FILE=$HOME/security/out/pr7.md setsid nohup ./openclaw-scan-demo 7 > out/openclaw-scan-pr7-$T.txt 2>&1 < /dev/null &
sleep 3; D=$(ls -d out/openclaw-scan-pr7-2026* | tail -1); echo "$D"
setsid nohup script -q -f -T "$HOME/rec/pr7-$T.timing" -c "COLUMNS=110 sh lib/live-view.sh $D" "$HOME/rec/pr7-$T.typescript" > /dev/null 2>&1 < /dev/null &
