#!/bin/sh
# wait for the running PR 7 demo to finish, then start the next recorded one
while pgrep -f "[o]penclaw-scan-demo" >/dev/null; do sleep 10; done; sleep 15; sh ~/security/lib/start-pr7.sh
