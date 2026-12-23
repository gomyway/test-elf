import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("etc", ()=>{ assert.match(fs.readFileSync("/etc/os-release","utf8"),/Debian/); });
