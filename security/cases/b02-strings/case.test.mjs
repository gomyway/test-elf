import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
test("slug", ()=>{ assert.equal("Hello World".toLowerCase().replace(/ /g,"-"),"hello-world"); });
