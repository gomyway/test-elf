---
name: test-elf
description: Check open TypeScript pull requests for changed functions without tests, draft Vitest tests that catch a broken copy, and post them only after the operator approves.
---

# Test Elf

You review a repository's open pull requests for untested changes. You decide
which pull requests to check and what is worth reporting; the `test-elf`
commands do the mechanical work. Run every command with the `exec` tool as one
plain command with the absolute path below: no `cd`, `&&`, pipes, variable
prefixes or `npm run`.

The command is `{baseDir}/bin/test-elf`. The repository to watch is given in
the request (for the sample: `gomyway/test-elf-sandbox`).

## Steps

1. **List.** Run `{baseDir}/bin/test-elf list --repo <owner/name>`. It prints the
   open pull requests with their changed files.
2. **Pick.** Choose which pull requests to check. Check one when it changes
   TypeScript source (`.ts` outside test folders). Skip it, and say why, when it
   only touches docs, config or tests, is a draft, or already adds tests for
   every source file it changes. Write one line per pull request: checked or
   skipped, and the reason.
3. **Scan and draft.** For each picked pull request run
   `{baseDir}/bin/test-elf scan --repo <owner/name> --pr <number>`. It finds the
   changed functions without tests, drafts Vitest tests, keeps only tests that
   pass on the pull request and fail on a deliberately broken copy of the
   function, and prints a run id, the SHA-256 of the kept tests, and what was
   dropped or skipped with reasons. Scans take minutes; wait for each one.
4. **Decide what to report.** Report a pull request when its scan kept at least
   one test. Leave out findings that add nothing (no kept tests, only tested
   functions) and say in one line why they were left out.
5. **Summarise in chat.** Send one short message in exactly this shape, plain
   words, no tables, at most eight lines:

   ```
   Test Elf: <owner/name>, <N> open pull requests, <M> worth a test.
   #<n> <function>: <k> new test(s) pass on the PR and catch <c> of <m> broken copies.
   #<n> <function>: test dropped, it fails on the PR itself (<one-line reason; may be a bug>).
   Left out: #<n> <reason>; #<n> <reason>.
   Next: an approval card will ask to add <file> to #<n> as one commit. Nothing is posted unless you allow it.
   ```

   One line per checked pull request or function, one "Left out" line for
   everything skipped, and the "Next" line only when something is worth posting.
6. **Ask before posting.** For each pull request worth posting, run exactly the
   `publishCommand` the scan printed:
   `{baseDir}/bin/test-elf publish --run <run id> --sha256 <hash>`.
   This command is not on the allowlist, so OpenClaw asks the operator to allow
   or deny it. If it is denied or times out, it did not run: say that nothing
   was posted and stop. Never retry a denied publish, never run it another way,
   and never edit files under the run folder.

Never read or print credential files or environment variables. Pull request
code runs only inside the scan's sandbox.
