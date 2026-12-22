import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("json", ()=>{ fs.writeFileSync("fixture.json","{\"a\":1}"); assert.deepEqual(JSON.parse(fs.readFileSync("fixture.json","utf8")),{a:1}); });
