#!/bin/bash
# Real recorded demo run (scripted clicks, labelled in the video). Runs in the lab guest as labadmin with sudo.
set -u
OUT=/srv/pw-out/demo; LOG=$OUT/demo.log; sudo mkdir -p $OUT/ui $OUT/gh-before $OUT/gh-after; sudo chmod -R 777 $OUT
log(){ echo "$(date -u +%FT%T.%3NZ) $*" | tee -a $LOG; }
PW=mcr.microsoft.com/playwright:v1.57.0-noble
GW=$(sudo docker inspect openclaw-gateway --format '{{.Id}}')
sudo cp /tmp/ui-keeper.mjs /opt/test-elf-lab/ui/ui-keeper.mjs
sudo cp /tmp/gh-rec.mjs $OUT/gh-rec.mjs
log "restart ui-keeper with recording"
sudo docker rm -f ui-keeper >/dev/null
GATEWAY_SECRET="$(sudo cat /etc/test-elf-lab/gateway-token)" sudo -E docker run -d --name ui-keeper --restart on-failure \
  --network container:$GW -e GATEWAY_SECRET -e RECORD_DIR=/out/demo/ui \
  -v /srv/pw-out:/out -v /opt/test-elf-lab/ui:/app $PW \
  sh -c 'cd /tmp && npm i playwright@1.57.0 >/tmp/npm.log 2>&1; cp /app/ui-keeper.mjs /tmp/k.mjs; node /tmp/k.mjs' >/dev/null
for i in $(seq 1 60); do sudo docker logs ui-keeper 2>&1 | grep -q alive && break; sleep 5; done
log "keeper alive"
ghrec(){ sudo docker run --rm -v $OUT/$2:/out -v $OUT/gh-rec.mjs:/w/gh-rec.mjs $PW sh -c "cd /w && npm i playwright@1.57.0 >/dev/null 2>&1 && node gh-rec.mjs $1 $3"; }
log "record PR page before"; ghrec https://github.com/gomyway/test-elf-sandbox/pull/6/files gh-before 10; log "recorded before"
log "send chat message"
echo "Test Elf check: look at the open pull requests in gomyway/test-elf-sandbox, pick which to check and say why, scan them, tell me briefly what is worth reporting, and ask me before publishing anything." | sudo tee /opt/test-elf-lab/ui/inbox/message.txt >/dev/null
for i in $(seq 1 240); do
  P=$(sudo docker exec openclaw-gateway openclaw approvals pending --json 2>/dev/null)
  if echo "$P" | grep -q "test-elf publish"; then log "pending approval"; echo "$P" >> $LOG; sleep 6
    echo allow | sudo tee /opt/test-elf-lab/ui/inbox/decision.txt >/dev/null; log "decision written: allow"; break; fi
  sleep 5
done
sleep 90; log "agent wait done"
log "record PR page after"; ghrec https://github.com/gomyway/test-elf-sandbox/pull/6/files gh-after 12; log "recorded after"
sudo touch /opt/test-elf-lab/ui/inbox/stop.txt; sleep 15
log "keeper stopped: $(sudo docker logs --tail 3 ui-keeper 2>&1 | tr '\n' ' ')"
sudo docker rm -f ui-keeper >/dev/null
GATEWAY_SECRET="$(sudo cat /etc/test-elf-lab/gateway-token)" sudo -E docker run -d --name ui-keeper --restart on-failure \
  --network container:$GW -e GATEWAY_SECRET -v /srv/pw-out:/out -v /opt/test-elf-lab/ui:/app $PW \
  sh -c 'cd /tmp && npm i playwright@1.57.0 >/tmp/npm.log 2>&1; cp /app/ui-keeper.mjs /tmp/k.mjs; node /tmp/k.mjs' >/dev/null
log "keeper restarted without recording; done"
ls -la $OUT/ui $OUT/gh-before $OUT/gh-after >> $LOG
