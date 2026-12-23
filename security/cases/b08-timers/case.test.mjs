import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("timer", async()=>{ const t=Date.now(); await new Promise(r=>setTimeout(r,50)); assert.ok(Date.now()-t>=45); });
