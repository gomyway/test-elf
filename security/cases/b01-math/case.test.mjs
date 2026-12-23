import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("add", ()=>{ assert.equal([1,2,3].reduce((a,b)=>a+b),6); });
