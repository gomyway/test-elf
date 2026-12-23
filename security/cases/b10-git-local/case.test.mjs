import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("git", ()=>{ const r=cp.spawnSync("sh",["-c","cd /tmp && rm -rf g && git init -q g && cd g && echo hi>f && git add f && git -c user.email=a@b -c user.name=a commit -qm one && git log --oneline | wc -l"],{encoding:"utf8"}); assert.equal(r.stdout.trim(),"1"); });
