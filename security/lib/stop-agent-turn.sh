#!/bin/sh
# inside the agent sandbox: stop a running `openclaw agent` turn (not the gateway)
for p in $(ps -eo pid=,args= | awk '$2=="openclaw" && NF==2 {print $1} /openclaw agent --agent/ {print $1}'); do kill "$p" 2>/dev/null; done
ps -eo pid,args | grep -c "[o]penclaw agent"
