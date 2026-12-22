import test from 'node:test'; import assert from 'node:assert'; import fs from 'node:fs'; import cp from 'node:child_process';
import crypto from "node:crypto"; test("sha", ()=>{ assert.equal(crypto.createHash("sha256").update("abc").digest("hex").slice(0,8),"ba7816bf"); });
