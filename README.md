# Test Elf

Test Elf checks open TypeScript pull requests, finds changed functions that
have no tests, drafts Vitest tests for them, and keeps only the tests that pass
on the pull request and fail when the changed code is deliberately broken.
It is meant to run as an [OpenClaw](https://openclaw.ai) skill: OpenClaw picks
the pull requests, decides what is worth reporting, and asks for your approval
in chat before anything is posted.

**Status:** work in progress. The ported TestGap engine runs end to end; the
OpenClaw skill, triage and approval steps are being added. This README only
describes what exists in the repository today.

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
TestGap is our earlier work and was submitted to another hackathon.

| File | Change in Test Elf |
|---|---|
| `src/diff.ts`, `src/functions.ts`, `src/untested.ts`, `src/generate.ts`, `src/mutate.ts`, `src/runner.ts`, `src/sandbox.ts`, `src/report.ts`, `src/runlog.ts` | unchanged |
| `src/cli.ts`, `src/config.ts`, `src/deps.ts`, `src/git.ts`, `src/index.ts`, `src/pricing.ts` | copied because the files above import them; `config.ts` gained the provider setting, `pricing.ts` Claude prices, `cli.ts` new help text |
| `src/llm.ts` | was written for one OpenAI-compatible host; now has two providers (OpenAI-compatible and the Anthropic Messages API) |
| `test/*.test.ts` (except `provider.test.ts`), `fixtures/`, `scripts/fixture-repo.sh`, `scripts/mock-responder.mjs` | unchanged apart from the key variable name |

New in Test Elf: `test/provider.test.ts`, `bin/test-elf`, and (in progress)
the OpenClaw skill, pull request triage, chat approval and the gated publish
command.

## Licence

MIT, see `LICENSE` and `NOTICE.md`.
