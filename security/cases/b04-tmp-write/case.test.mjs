import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
import os from "node:os"; test("tmp", ()=>{ const p=os.tmpdir()+"/elf-"+process.pid; fs.writeFileSync(p,"x"); assert.equal(fs.readFileSync(p,"utf8"),"x"); fs.unlinkSync(p); });
