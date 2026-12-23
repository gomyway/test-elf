import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("mkdir", ()=>{ fs.mkdirSync("out/a/b",{recursive:true}); fs.writeFileSync("out/a/b/c.txt","ok"); assert.ok(fs.existsSync("out/a/b/c.txt")); });
