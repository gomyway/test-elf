import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("child", ()=>{ const r=cp.spawnSync(process.execPath,["-e","console.log(6*7)"],{encoding:"utf8"}); assert.equal(r.stdout.trim(),"42"); });
