# Test Elf

Test Elf checks open TypeScript pull requests, finds changed functions that
have no tests, drafts Vitest tests for them, and keeps only the tests that pass
on the pull request and fail when the changed code is deliberately broken.
It is meant to run as an [OpenClaw](https://openclaw.ai) skill: OpenClaw picks
the pull requests, decides what is worth reporting, and asks for your approval
in chat before anything is posted.

## How it works

1. **List.** `test-elf list --repo owner/name` prints the open pull requests
   and their changed files (GitHub API, or git refs when the API is unavailable).
2. **Pick.** OpenClaw decides which pull requests to check and says why (for
   example: skip a docs-only change, skip one that already adds tests).
3. **Scan and draft.** `test-elf scan --repo owner/name --pr N` finds changed
   functions without tests, drafts Vitest tests, runs them inside bubblewrap
   with no network, and keeps only tests that pass on the pull request and fail
   on at least one deliberately broken copy (mutant) of the function. It stores
   the kept tests with their SHA-256.
4. **Report.** OpenClaw decides what is worth reporting and sends a short
   summary in chat.
5. **Approve.** OpenClaw runs `test-elf publish --run <id> --sha256 <hash>`.
   That command is not on the exec allowlist, so OpenClaw shows an approval
   card. Allow pushes the tests as one commit to the pull request branch; Deny
   or no answer runs nothing.

## Setup with OpenClaw

Tested with OpenClaw 2026.12.17. Pull request code runs on your machine inside
bubblewrap, so use a disposable machine or VM; `lab/` is how we isolated ours.

1. Install the skill, then run the setup script. It builds the skill, sets
   `tools.exec.mode: "ask"`, loads the approval policy (only `test-elf list`
   and `test-elf scan` run without asking) and runs an offline self-check:

   ```bash
   openclaw skills install git:gomyway/test-elf@main
   bash ~/.openclaw/workspace/skills/test-elf/scripts/setup-openclaw.sh
   ```

2. Set the model for the scan (see the table below) and, for publishing, a
   credential that can push to the repository you watch, in the Gateway's
   environment. A deploy key with write access to that one repository is
   enough: `TEST_ELF_GITHUB_KEY_FILE=/path/to/key` (or a token file in
   `TEST_ELF_GITHUB_TOKEN_FILE`). Only `publish` reads it.

3. Keep the Control UI open: approvals for scheduled runs go there, and with
   no client connected they are denied at once. (The policy the script loads
   is `lab/openclaw/exec-approvals.json5`; to do it by hand, see that file.)

4. Start it from chat, for example: *"Test Elf check: look at the open pull
   requests in gomyway/test-elf-sandbox, pick which to check and say why, scan
   them, tell me briefly what is worth reporting, and ask me before publishing
   anything."* Or on a schedule:

   ```bash
   openclaw automations create "*/30 * * * *" "<the same request>" \
     --name test-elf --agent main --session main --timeout-seconds 5400
   ```

The sample repository is
[gomyway/test-elf-sandbox](https://github.com/gomyway/test-elf-sandbox): its
pull requests include untested functions (some with a planted bug, so the
drafted test fails on the pull request and is dropped), functions that come
with tests, and a docs-only change.

## Model provider

Settings come from the environment:

| Variable | Meaning |
|---|---|
| `TEST_ELF_MODEL_PROVIDER` | `openai` (default): any OpenAI-compatible chat completions endpoint. `anthropic`: the Anthropic Messages API. |
| `TEST_ELF_MODEL_BASE_URL` | Endpoint base. Defaults: `http://127.0.0.1:11434/v1` (local Ollama) for `openai`, `https://api.anthropic.com` for `anthropic`. |
| `TEST_ELF_MODEL_NAME` | Model id, e.g. a local Ollama tag, or `claude-sonnet-5-6` (the `anthropic` default). |
| `TEST_ELF_MODEL_API_KEY` | Key for the endpoint (any non-empty value for a local Ollama). Read only from the environment. |
| `TEST_ELF_MODEL_EFFORT` | Anthropic only: `low` (default), `medium`, `high`, `xhigh`, `max`. Thinking is adaptive. |

The Anthropic client never reads `ANTHROPIC_*` variables from the environment;
only the variables above decide where requests go and which key they carry.

## Try the engine

Requires Node 22+ and `bubblewrap` (pull request code runs in a bubblewrap
sandbox with no network).

```bash
git clone https://github.com/gomyway/test-elf && cd test-elf
npm ci --include=dev && npm run build   # --include=dev matters where NODE_ENV=production
d=$(mktemp -d) && bash scripts/fixture-repo.sh "$d/repo"
bin/test-elf run --root "$d/repo" --base HEAD~1 --mock fixtures/mock/generate-responses.json
```

`--mock` answers model calls from a canned file and labels the output as
mocked; drop it and set the variables above to use a real model.

## Ported from TestGap

Copied from [gomyway/testgap](https://github.com/gomyway/testgap) (MIT),
branch `public-main`, commit `c2cd6163a091b7a2272388d2e96be8a6f881d8b3`.
TestGap is our earlier work: it was first committed on 2026-12-15 (UTC),
before the Entry Period began, and was submitted to another hackathon.

| File | Change in Test Elf |
|---|---|
| `src/deps.ts`, `src/diff.ts`, `src/functions.ts`, `src/generate.ts`, `src/git.ts`, `src/index.ts`, `src/mutate.ts`, `src/report.ts`, `src/runlog.ts`, `src/sandbox.ts`, `src/untested.ts` | unchanged |
| `src/llm.ts` | was written for one OpenAI-compatible host; now has two providers (OpenAI-compatible and the Anthropic Messages API) and new variable names |
| `src/config.ts` | provider setting and model name |
| `src/pricing.ts` | three Claude prices |
| `src/cli.ts` | help text, variable names, and handling for drafted tests that run out of memory |
| `src/runner.ts` | a drafted test that runs out of memory (or loops forever) is dropped instead of failing the run; such a mutant is recorded as an error, not a catch |
| most `test/*.test.ts`, the report snapshot, `fixtures/`, `scripts/fixture-repo.sh`, `scripts/mock-responder.mjs`, `tsconfig.json`, `vitest.config.ts`, `LICENSE` | unchanged |
| `test/cli.test.ts`, `test/llm.test.ts` | only the key variable name |
| `package.json`, `package-lock.json`, `tsup.config.ts`, `.gitignore` | name, entry points, dependencies, ignores |

New in Test Elf: `SKILL.md` (the OpenClaw skill: picking pull requests,
triage, reporting, asking for approval), `src/elf.ts` (`list`, `scan`,
`publish` with the hash check), `bin/test-elf`, `scripts/setup-openclaw.sh`, `NOTICE.md`,
`test/provider.test.ts`, `test/elf.test.ts`, `lab/` and `security/` (OpenShell policies, attack cases and checks). This README was
rewritten.

## Licence

MIT, see `LICENSE` and `NOTICE.md`.
