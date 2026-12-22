import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
import zlib from "node:zlib"; test("gzip", ()=>{ assert.equal(zlib.gunzipSync(zlib.gzipSync("elf")).toString(),"elf"); });
