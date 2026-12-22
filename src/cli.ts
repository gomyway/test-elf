/**
 * Command-line entry point.
 *
 *   testgap run --base origin/main --head HEAD [--max-functions <n>]
 *   testgap run --diff <file> --root <dir>
 *   testgap functions|analyze --diff <file> --root <dir>
 *   testgap generate --diff <file> --root <dir> [--mock <responses.json>]
 *   testgap ping [--mock <response.json>] [--model <id>]
 *
 * `run` diffs `base...head` (default `origin/main...HEAD`), analyses the head
 * tree, generates Vitest tests for the changed-but-untested functions, runs
 * them on head and keeps only the ones that catch a mutant. `--mock <file>`
 * answers model requests from a canned JSON file instead of the network and
 * labels the output as mocked.
 */

import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseUnifiedDiff } from "./diff.js";
import {
  changedFunctions,
  exportedCallerOf,
  type ChangedFunction,
} from "./functions.js";
import { generateTests, type GenerateChat } from "./generate.js";
import {
  gitDiff,
  materializeRef,
  removeMaterialized,
  trackedFileCount,
} from "./git.js";
import { chatComplete, hasApiKey, LlmError, probeModel } from "./llm.js";
import type { ChatOptions } from "./llm.js";
import { explicitModel, maxTrackedFiles } from "./config.js";
import {
  buildReportData,
  renderReport,
  summaryLine,
  type CaughtMutant,
  type DroppedTest,
  type MutantVerdict,
  type ReportFormat,
  type VerifiedTest,
} from "./report.js";
import { modulesDirectory } from "./deps.js";
import {
  createWorkspace,
  DependencyInstallError,
  OutOfMemoryError,
  removeWorkspace,
  runInWorkspace,
  verifyInWorkspace,
  type RunOptions,
  type RunReport,
} from "./runner.js";
import {
  runLogLine,
  RunLogStream,
  type RunLogBaselineFailure,
  type RunLogSkip,
} from "./runlog.js";
import { detectSandbox } from "./sandbox.js";
import { analyzeUsage } from "./untested.js";

interface Options {
  readonly diff: string | null;
  readonly root: string;
  readonly base: string | null;
  readonly head: string | null;
  readonly maxFunctions: number | null;
  readonly mock: string | null;
  readonly baseUrl: string | null;
  readonly model: string | null;
  readonly maxTokens: number | null;
  readonly noMutate: boolean;
  readonly format: ReportFormat | null;
  readonly out: string | null;
}

const USAGE =
  "usage: testgap <functions|analyze|generate|run|ping> [options]";

const HELP = `${USAGE}

Commands:
  run         diff base...head, generate tests for changed-but-untested
              functions, run them on head and keep only bug-catching tests
  generate    write a Vitest file per changed-but-untested function
  analyze     print how many changed functions are untested
  functions   print the changed functions as JSON
  ping        send one tiny completion and print model, tokens, duration

Options:
  --base <ref>          base of the diff (default origin/main; run only)
  --head <ref>          head of the diff (default HEAD; run only)
  --max-functions <n>   analyse at most n untested functions
  --diff <file>         use a saved unified diff instead of git
  --root <dir>          repository directory (default .)
  --mock <file>         answer model requests from a canned JSON file
  --format <md|json>    render a report instead of the line output (run)
  --out <path>          write the report to a file (requires --format)
  --model <id>          model id override
  --max-tokens <n>      generation token budget (default 8192; also TESTGAP_MAX_TOKENS)
  --base-url <url>      API base URL override
  --no-mutate           skip the mutation stage (run)
  --help                show this help

Model settings come from the environment: TEST_ELF_MODEL_PROVIDER (openai, the
default, for any OpenAI-compatible endpoint; or anthropic for the Messages API),
TEST_ELF_MODEL_BASE_URL, TEST_ELF_MODEL_NAME and TEST_ELF_MODEL_EFFORT.
The key is read only from TEST_ELF_MODEL_API_KEY.`;

/**
 * Runs the drafted tests on head. If the combined run exhausts its bounded
 * heap (for example one drafted test drives the changed code into an endless
 * loop), each file is run on its own and a file that still runs out of memory
 * is recorded as failing on head, so only that test is dropped
 * (Test Elf addition to the ported runner).
 */
function runHeadContainingOom(
  workspace: string,
  files: readonly string[],
  runOptions: Parameters<typeof runInWorkspace>[2],
): RunReport {
  try {
    return runInWorkspace(workspace, files, runOptions);
  } catch (error) {
    if (!(error instanceof OutOfMemoryError) || files.length === 0) throw error;
  }
  process.stderr.write("head run ran out of memory; running each drafted test file on its own\n");
  const reports: RunReport[] = [];
  for (const file of files) {
    try {
      reports.push(runInWorkspace(workspace, [file], runOptions));
    } catch (error) {
      if (!(error instanceof OutOfMemoryError)) throw error;
      process.stderr.write(`${file} ran out of memory on head; it will be dropped\n`);
      reports.push({
        results: [],
        passed: 0,
        failed: 1,
        skipped: 0,
        collectionErrors: [
          { file, message: "ran out of memory on the pull request head (the test likely drives the code into an endless loop)" },
        ],
        exitCode: 134,
        timedOut: false,
        output: "",
        ok: false,
        runnerConfigError: null,
      });
    }
  }
  return {
    results: reports.flatMap((r) => r.results),
    passed: reports.reduce((n, r) => n + r.passed, 0),
    failed: reports.reduce((n, r) => n + r.failed, 0),
    skipped: reports.reduce((n, r) => n + r.skipped, 0),
    collectionErrors: reports.flatMap((r) => r.collectionErrors),
    exitCode: reports.every((r) => r.ok) ? 0 : 1,
    timedOut: reports.some((r) => r.timedOut),
    output: reports.map((r) => r.output).join("\n").slice(-4000),
    ok: reports.every((r) => r.ok),
    runnerConfigError: reports.find((r) => r.runnerConfigError !== null)?.runnerConfigError ?? null,
  };
}

function parseArgs(argv: readonly string[]): {
  command: string;
  options: Options;
} {
  const [command, ...rest] = argv;
  if (command === undefined) {
    throw new Error(USAGE);
  }
  let diff: string | null = null;
  let root = ".";
  let base: string | null = null;
  let head: string | null = null;
  let maxFunctions: number | null = null;
  let mock: string | null = null;
  let baseUrl: string | null = null;
  let model: string | null = null;
  let maxTokensValue: number | null = null;
  let noMutate = false;
  let format: ReportFormat | null = null;
  let out: string | null = null;

  const valueOf = (index: number, flag: string): string => {
    const value = rest[index + 1];
    if (value === undefined) {
      throw new Error(`missing value for ${flag}`);
    }
    return value;
  };

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--diff") {
      diff = valueOf(index, "--diff");
      index += 1;
    } else if (arg === "--root") {
      root = valueOf(index, "--root");
      index += 1;
    } else if (arg === "--base") {
      base = valueOf(index, "--base");
      index += 1;
    } else if (arg === "--head") {
      head = valueOf(index, "--head");
      index += 1;
    } else if (arg === "--max-functions") {
      const value = Number(valueOf(index, "--max-functions"));
      if (!Number.isInteger(value) || value < 0) {
        throw new Error("--max-functions must be a non-negative integer");
      }
      maxFunctions = value;
      index += 1;
    } else if (arg === "--mock") {
      mock = valueOf(index, "--mock");
      index += 1;
    } else if (arg === "--base-url") {
      baseUrl = valueOf(index, "--base-url");
      index += 1;
    } else if (arg === "--model") {
      model = valueOf(index, "--model");
      index += 1;
    } else if (arg === "--max-tokens") {
      const value = Number(valueOf(index, "--max-tokens"));
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error("--max-tokens must be a positive integer");
      }
      maxTokensValue = value;
      index += 1;
    } else if (arg === "--no-mutate") {
      noMutate = true;
    } else if (arg === "--format") {
      const value = valueOf(index, "--format");
      if (value !== "md" && value !== "json") {
        throw new Error(`unknown format: ${value}`);
      }
      format = value;
      index += 1;
    } else if (arg === "--out") {
      out = valueOf(index, "--out");
      index += 1;
    } else {
      throw new Error(`unknown argument: ${arg ?? ""}`);
    }
  }

  return {
    command,
    options: {
      diff,
      root,
      base,
      head,
      maxFunctions,
      mock,
      baseUrl,
      model,
      maxTokens: maxTokensValue,
      noMutate,
      format,
      out,
    },
  };
}

function loadMockResponses(path: string): readonly unknown[] {
  const parsed: unknown = JSON.parse(readFileSync(resolve(path), "utf8"));
  let responses: readonly unknown[];
  if (Array.isArray(parsed)) {
    responses = parsed;
  } else if (parsed !== null && typeof parsed === "object") {
    const nested = (parsed as { responses?: unknown }).responses;
    responses = Array.isArray(nested) ? nested : [parsed];
  } else {
    responses = [parsed];
  }
  if (responses.length === 0) {
    throw new Error(`mock fixture ${path} contains no responses`);
  }
  return responses;
}

function makeMockFetch(responses: readonly unknown[]): typeof fetch {
  let index = 0;
  const impl = async (): Promise<Response> => {
    const body = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return impl as typeof fetch;
}

async function scriptedChat(path: string): Promise<GenerateChat> {
  const loaded = (await import(pathToFileURL(resolve(path)).href)) as {
    default?: (prompt: string) => string;
  };
  const respond = loaded.default;
  if (typeof respond !== "function") {
    throw new Error("a scripted mock module must default-export a function");
  }
  return async (options: ChatOptions) => {
    const prompt = options.messages[options.messages.length - 1]?.content ?? "";
    return {
      text: respond(prompt),
      model: "scripted-mock",
      usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
      ms: 0,
      finishReason: "stop",
      retryCount: 0,
      attempts: [
        {
          model: "scripted-mock",
          finishReason: "stop",
          empty: false,
          usage: { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
        },
      ],
    };
  };
}

async function makeChat(options: Options): Promise<{
  chat: GenerateChat | undefined;
  mocked: boolean;
}> {
  if (options.mock === null) {
    return { chat: undefined, mocked: false };
  }
  if (/\.(mjs|cjs)$/.test(options.mock)) {
    // A scripted responder module default-exports (prompt) => content. It is
    // the offline stand-in for the model in demos and local exercises; no key
    // is needed and none is read.
    return { chat: await scriptedChat(options.mock), mocked: true };
  }
  const fetchImpl = makeMockFetch(loadMockResponses(options.mock));
  return {
    chat: async (opts: ChatOptions) =>
      chatComplete({ ...opts, fetchImpl, apiKey: "mocked-no-network", provider: "openai" }),
    mocked: true,
  };
}

async function runPing(options: Options): Promise<number> {
  if (!hasApiKey()) {
    process.stderr.write("TEST_ELF_MODEL_API_KEY not set\n");
    return 2;
  }

  let fetchImpl: typeof fetch | undefined;
  let mocked = false;
  if (options.mock !== null) {
    mocked = true;
    fetchImpl = makeMockFetch(loadMockResponses(options.mock));
  }
  const pingModel = options.model ?? explicitModel();
  if (!mocked && pingModel === null) {
    process.stderr.write(
      'no model configured: pass --model <id> or set TESTGAP_MODEL (use "auto" to let the route choose)\n',
    );
    return 2;
  }

  try {
    const result = await chatComplete({
      messages: [{ role: "user", content: "Reply with the single word: pong." }],
      maxTokens: 16,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
      ...(options.baseUrl === null ? {} : { baseUrl: options.baseUrl }),
      ...(pingModel === null ? {} : { model: pingModel }),
    });
    const suffix = mocked ? " (mocked)" : "";
    process.stdout.write(
      `model=${result.model} tokens=${result.usage.totalTokens} ms=${result.ms}${suffix}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    return error instanceof LlmError ? 1 : 2;
  }
}

/** Runs the CLI and returns the process exit code. */
export async function main(argv: readonly string[]): Promise<number> {
  if (argv.includes("--help") || argv[0] === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }

  let parsed: { command: string; options: Options };
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 2;
  }

  const { command, options } = parsed;

  if (options.out !== null && options.format === null) {
    process.stderr.write("--out requires --format md|json\n");
    return 2;
  }

  if (command === "ping") {
    return runPing(options);
  }

  if (
    command !== "functions" &&
    command !== "analyze" &&
    command !== "generate" &&
    command !== "run"
  ) {
    process.stderr.write(`unknown command: ${command}\n`);
    return 2;
  }

  const root = resolve(options.root);

  // Work out the change set. `run` can diff git refs; every other command, and
  // `run` with --diff, uses a saved unified diff against the working tree.
  let diffText: string;
  let analysisRoot = root;
  let materialized: string | null = null;
  try {
    if (options.diff !== null) {
      diffText = readFileSync(resolve(options.diff), "utf8");
    } else if (command === "run") {
      const base = options.base ?? "origin/main";
      const head = options.head ?? "HEAD";
      try {
        diffText = gitDiff(root, base, head);
        materialized = materializeRef(root, head);
        analysisRoot = materialized;
      } catch (error) {
        process.stderr.write(`${(error as Error).message}\n`);
        return 2;
      }
    } else {
      process.stderr.write("missing --diff <file>\n");
      return 2;
    }
    return await runCommand(
      command,
      options,
      analysisRoot,
      diffText,
    );
  } finally {
    if (materialized !== null) {
      removeMaterialized(materialized);
    }
  }
}

/** Emits a run-level failure result with its run-log line and exits non-zero. */
function emitRunFailure(input: {
  readonly failure: string;
  readonly functionsMapped: number;
  readonly mocked: boolean;
  readonly format: ReportFormat | null;
  readonly out: string | null;
  readonly runLog: RunLogStream | null;
  readonly durationMs: number;
  readonly skipped?: readonly RunLogSkip[];
}): number {
  const data = buildReportData({
    generated: 0,
    passOnHead: 0,
    functionsMapped: input.functionsMapped,
    verifiedTests: [],
    dropped: 0,
    failedBaseline: 0,
    droppedTests: [],
    mocked: input.mocked,
    models: [],
    providerModels: [],
    truncated: 0,
    usageByModel: {},
    testRepairs: [],
    ...(input.skipped === undefined ? {} : { skipped: input.skipped }),
    failure: input.failure,
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    },
    durationMs: input.durationMs,
    headResults: [],
    mutantVerdicts: [],
  });
  process.stderr.write(`${input.failure}\n`);
  if (input.format === null) {
    process.stdout.write(`${summaryLine(data.summary)}\n`);
    process.stdout.write(`${runLogLine(data.runLog)}\n`);
  } else {
    const text = renderReport(data, input.format);
    if (input.out === null) {
      process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    } else {
      writeFileSync(resolve(input.out), text);
    }
  }
  input.runLog?.append(data.runLog);
  input.runLog?.close();
  return 1;
}

async function runCommand(
  command: string,
  options: Options,
  root: string,
  diffText: string,
): Promise<number> {
  // Incremental run log: one appended, flushed line per event, so a crash
  // still leaves every line written so far.
  const runLogTarget = process.env["TESTGAP_RUN_LOG"];
  const runLog =
    runLogTarget !== undefined && runLogTarget.length > 0
      ? new RunLogStream(runLogTarget)
      : null;
  if (command === "run") {
    runLog?.append({
      event: "start",
      time: new Date().toISOString(),
      command: "run",
    });
  }
  // Guard for repos too large to handle, before mapping.
  const trackedFiles = trackedFileCount(root);
  const trackedLimit = maxTrackedFiles();
  if (trackedFiles !== null && trackedFiles > trackedLimit) {
    return emitRunFailure({
      failure: `out of memory, repo too large: ${trackedFiles} tracked files (limit ${trackedLimit})`,
      functionsMapped: 0,
      mocked: options.mock !== null,
      format: options.format,
      out: options.out,
      runLog,
      durationMs: 0,
    });
  }
  const functions = changedFunctions(root, parseUnifiedDiff(diffText));

  if (command === "functions") {
    process.stdout.write(`${JSON.stringify(functions, null, 2)}\n`);
    return 0;
  }

  const usage = analyzeUsage(root, functions);
  // Only exported functions are test targets. A changed module-private
  // function cannot be imported by a generated test, so it is tested
  // through an exported caller that calls it; without such a caller it is
  // skipped with a logged reason.
  const testedIds = new Set(
    usage.filter((entry) => entry.tested).map((entry) => entry.function.id),
  );
  const moduleSources = new Map<string, string>();
  const privatePlan = new Map<
    string,
    { caller: ChangedFunction; callerTested: boolean }
  >();
  for (const entry of usage) {
    const func = entry.function;
    if (entry.tested || func.exported !== false) {
      continue;
    }
    let source = moduleSources.get(func.file);
    if (source === undefined) {
      try {
        source = readFileSync(join(root, func.file), "utf8");
      } catch {
        source = "";
      }
      moduleSources.set(func.file, source);
    }
    if (source.length === 0) {
      continue;
    }
    const caller = exportedCallerOf(source, func);
    if (caller !== null) {
      privatePlan.set(func.id, {
        caller,
        callerTested: testedIds.has(caller.id),
      });
    }
  }
  const targetList: ChangedFunction[] = usage
    .filter((entry) => !entry.tested && entry.function.exported !== false)
    .map((entry) => entry.function);
  for (const plan of privatePlan.values()) {
    if (!plan.callerTested) {
      targetList.push(plan.caller);
    }
  }
  const allTargets = [
    ...new Map(targetList.map((func) => [func.id, func])).values(),
  ];
  const targets =
    options.maxFunctions === null
      ? allTargets
      : allTargets.slice(0, options.maxFunctions);
  const targetIds = new Set(targets.map((func) => func.id));
  // Every mapped function that is not exercised directly or through an
  // exported caller gets a recorded reason: module-private (no exported
  // caller), already tested, or beyond the --max-functions limit.
  const skipped = usage
    .filter((entry) => {
      if (targetIds.has(entry.function.id)) {
        return false;
      }
      const plan = privatePlan.get(entry.function.id);
      return plan === undefined || plan.callerTested || !targetIds.has(plan.caller.id);
    })
    .map((entry) => {
      const plan = privatePlan.get(entry.function.id);
      const skip_reason =
        entry.function.exported === false
          ? plan === undefined
            ? "private"
            : plan.callerTested
              ? "tested"
              : "max-functions"
          : entry.tested
            ? "tested"
            : "max-functions";
      return { id: entry.function.id, skip_reason };
    });
  if (command !== "functions" && command !== "analyze") {
    if (options.format === null || command === "generate") {
      for (const skip of skipped) {
        process.stdout.write(`skipped ${skip.id} (${skip.skip_reason})\n`);
      }
      for (const [privateId, plan] of privatePlan) {
        if (!plan.callerTested && targetIds.has(plan.caller.id)) {
          process.stdout.write(
            `testing ${privateId} through exported caller ${plan.caller.id}\n`,
          );
        }
      }
    }
  }
  const { chat, mocked } = await makeChat(options);
  const live = !mocked;
  const explicit = options.model ?? explicitModel();
  if (live && explicit === null) {
    process.stderr.write(
      'no model configured: pass --model <id> or set TESTGAP_MODEL (use "auto" to let the route choose)\n',
    );
    return 2;
  }
  if (live && explicit === "auto") {
    // "auto" lets the route pick a model, so make one small test call first
    // and stop with the HTTP status unless it answers 200. The probe uses a
    // generous budget and passes on a well-formed 200 even with empty text,
    // since a reasoning model may spend the budget before emitting text.
    try {
      const probe = await probeModel({
        model: "auto",
        ...(options.baseUrl === null ? {} : { baseUrl: options.baseUrl }),
      });
      process.stderr.write(
        `model probe ok: provider reported ${probe.model}\n`,
      );
    } catch (error) {
      const status = error instanceof LlmError ? error.status : null;
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `model probe for "auto" failed: ${
          status !== null ? `HTTP ${status}` : message
        }\n`,
      );
      return 1;
    }
  }
  const loggedChat: GenerateChat | undefined =
    chat === undefined
      ? undefined
      : async (chatOptions: ChatOptions) => {
          try {
            const answer = await chat(chatOptions);
            if (command === "run") {
              runLog?.append({
                event: "attempt",
                time: new Date().toISOString(),
                model: answer.model,
                tokens: answer.usage.totalTokens,
                finish_reason: answer.finishReason,
              });
            }
            return answer;
          } catch (error) {
            if (command === "run") {
              runLog?.append({
                event: "attempt",
                time: new Date().toISOString(),
                error: (error as Error).message.slice(0, 200),
              });
            }
            throw error;
          }
        };
  const generateOptions = {
    ...(loggedChat === undefined ? {} : { chat: loggedChat }),
    ...(explicit === null ? {} : { model: explicit }),
    ...(options.maxTokens === null ? {} : { maxTokens: options.maxTokens }),
  };

  if (command === "generate") {
    const report = await generateTests(root, targets, generateOptions);
    for (const entry of report.generated) {
      process.stdout.write(
        `wrote ${entry.path} (${entry.func.name}, attempt ${entry.attempts})\n`,
      );
    }
    for (const failure of report.failures) {
      process.stderr.write(
        `failed ${failure.func.id} [${failure.reason}]: ${failure.error}\n`,
      );
    }
    const suffix = mocked ? " (mocked)" : "";
    process.stdout.write(
      `${report.generated.length} generated, ${report.failures.length} failed${suffix}\n`,
    );
    return report.failures.length === 0 ? 0 : 1;
  }

  // `run` works entirely inside a throwaway copy: generation writes only into
  // the copy, so the analysed tree stays byte-for-byte unchanged.
  if (command === "run") {
    const runStarted = Date.now();
    const toolRoot = dirname(dirname(fileURLToPath(import.meta.url)));
    const readOnly: string[] = [toolRoot];
    try {
      readOnly.push(modulesDirectory());
    } catch {
      // Dependencies are checked later; the sandbox only needs what exists.
    }
    const sandbox = detectSandbox(readOnly);
    const allowUnsandboxed =
      process.env["TESTGAP_ALLOW_UNSANDBOXED_TESTS"] === "1";
    if (sandbox === null && !allowUnsandboxed) {
      process.stderr.write(
        "test isolation is unavailable (no working bubblewrap); refusing to run untrusted tests\n",
      );
      return 2;
    }
    if (targets.length === 0 && options.format === null) {
      process.stdout.write("nothing to add\n");
    }
    runLog?.append({
      event: "start",
      time: new Date().toISOString(),
      command: "run",
      phase: "workspace",
      functionsMapped: functions.length,
      targets: targets.length,
    });
    const runOptions: RunOptions = { sandbox, allowUnsandboxed };
    let workspace: string;
    try {
      workspace = createWorkspace(root);
    } catch (error) {
      if (!(error instanceof DependencyInstallError)) {
        throw error;
      }
      // Stop before any model call: never generate tests into a workspace
      // whose dependencies could not be installed.
      return emitRunFailure({
        failure: error.message,
        functionsMapped: functions.length,
        mocked,
        format: options.format,
        out: options.out,
        runLog,
        durationMs: Date.now() - runStarted,
        skipped,
      });
    }
    try {
      const human = options.format === null;
      const report = await generateTests(workspace, targets, generateOptions);
      if (human) {
        for (const entry of report.generated) {
          process.stdout.write(
            `wrote ${entry.path} (${entry.func.name}, attempt ${entry.attempts})\n`,
          );
        }
      }
      for (const failure of report.failures) {
        runLog?.append({
          event: "result",
          time: new Date().toISOString(),
          function: failure.func.id,
          outcome: "generation failed",
          reason: failure.reason,
        });
        process.stderr.write(
          `failed ${failure.func.id} [${failure.reason}]: ${failure.error}\n`,
        );
      }

      const files = report.generated.map((entry) => entry.path);
      const runReport: RunReport =
        files.length > 0
          ? runHeadContainingOom(workspace, files, runOptions)
          : {
              results: [],
              passed: 0,
              failed: 0,
              skipped: 0,
              collectionErrors: [],
              exitCode: 0,
              timedOut: false,
              output: "",
              ok: true,
              runnerConfigError: null,
            };
      for (const test of runReport.results) {
        runLog?.append({
          event: "result",
          time: new Date().toISOString(),
          file: test.file,
          name: test.name,
          status: test.status,
        });
        if (human) {
          process.stdout.write(
            `${test.status.toUpperCase()} ${test.file} > ${test.name} (${Math.round(test.durationMs)}ms)\n`,
          );
        }
        for (const message of test.failureMessages) {
          process.stderr.write(`${message}\n`);
        }
      }
      for (const failure of runReport.collectionErrors) {
        process.stderr.write(
          `ERROR ${failure.file.length > 0 ? failure.file : "vitest"}: ${failure.message}\n`,
        );
      }
      if (runReport.timedOut) {
        process.stderr.write("vitest run timed out\n");
      }

      let verified = 0;
      let dropped = 0;
      let failedBaseline = 0;
      let runnerConfigErrors = 0;
      const runnerConfigByTest = new Map<string, string>();
      const verifiedTests: VerifiedTest[] = [];
      const droppedTests: DroppedTest[] = [];
      for (const failure of report.failures) {
        droppedTests.push({
          functionId: failure.func.id,
          testFile: "",
          reason:
            failure.reason === "truncated"
              ? `truncated: ${failure.error.slice(0, 300)}`
              : `generation failed (${failure.reason}): ${failure.error.slice(0, 300)}`,
        });
      }
      const truncated = report.failures.filter(
        (failure) => failure.reason === "truncated",
      ).length;
      const budgetSkips = report.failures.filter(
        (failure) => failure.reason === "budget",
      ).length;
      const mutantVerdicts: MutantVerdict[] = [];
      const baselineFailures: RunLogBaselineFailure[] = [];
      if (!options.noMutate && report.generated.length > 0) {
        const entries = report.generated.map((entry) => ({
          func: entry.func,
          testFile: entry.path,
        }));
        const funcByTest = new Map(
          entries.map((entry) => [entry.testFile, entry.func]),
        );
        const outcomes = verifyInWorkspace(workspace, entries, runOptions);
        for (const outcome of outcomes) {
          runLog?.append({
            event: "result",
            time: new Date().toISOString(),
            function: outcome.functionId,
            file: outcome.testFile,
            outcome: outcome.runnerConfigError !== null
              ? "runner config error"
              : !outcome.baselinePassed
                ? "failed baseline"
                : outcome.verified
                  ? "verified"
                  : outcome.mutants.length === 0
                    ? "dropped: no mutants"
                    : "dropped: survived mutants",
          });
          if (outcome.pruned !== undefined && outcome.pruned.length > 0) {
            runLog?.append({
              event: "pruned",
              time: new Date().toISOString(),
              function: outcome.functionId,
              file: outcome.testFile,
              removed: outcome.pruned,
            });
          }
          if (
            outcome.runnerConfigError === null &&
            !outcome.baselinePassed
          ) {
            const output = outcome.baselineOutput ?? "";
            baselineFailures.push({ file: outcome.testFile, output });
            runLog?.append({
              event: "baseline",
              time: new Date().toISOString(),
              function: outcome.functionId,
              file: outcome.testFile,
              output,
            });
          }
          for (const mutant of outcome.mutants) {
            mutantVerdicts.push({
              mutantId: mutant.id,
              description: mutant.description,
              state: outcome.killed.includes(mutant.id)
                ? "KILLED"
                : outcome.survived.includes(mutant.id)
                  ? "SURVIVED"
                  : "ERROR",
              line: mutant.line,
            });
          }
          const describe = (id: string): CaughtMutant => {
            const mutant = outcome.mutants.find(
              (candidate) => candidate.id === id,
            );
            return {
              id,
              description: mutant?.description ?? "",
              line: mutant?.line ?? 0,
            };
          };
          for (const mutant of outcome.mutants) {
            const state = outcome.killed.includes(mutant.id)
              ? "KILLED"
              : outcome.survived.includes(mutant.id)
                ? "SURVIVED"
                : "ERROR";
            if (human) {
              process.stdout.write(
                `MUTANT ${state} ${mutant.id} (${mutant.description})\n`,
              );
            }
          }
          for (const error of outcome.errors) {
            process.stderr.write(`ERROR mutant ${error}\n`);
          }
          if (outcome.runnerConfigError !== null) {
            runnerConfigErrors += 1;
            runnerConfigByTest.set(outcome.testFile, outcome.runnerConfigError);
            droppedTests.push({
              functionId: outcome.functionId,
              testFile: outcome.testFile,
              reason: `runner config error: ${outcome.runnerConfigError}`,
            });
            process.stderr.write(
              `ERROR runner config ${outcome.testFile}: ${outcome.runnerConfigError}\n`,
            );
            rmSync(join(workspace, outcome.testFile), { force: true });
          } else if (!outcome.baselinePassed) {
            failedBaseline += 1;
            droppedTests.push({
              functionId: outcome.functionId,
              testFile: outcome.testFile,
              reason: "failed on the unchanged head",
            });
            process.stderr.write(
              `ERROR baseline ${outcome.testFile}: failed on the unchanged head, not verified\n`,
            );
            rmSync(join(workspace, outcome.testFile), { force: true });
          } else if (outcome.verified) {
            verified += 1;
            verifiedTests.push({
              functionId: outcome.functionId,
              file: funcByTest.get(outcome.testFile)?.file ?? "",
              testFile: outcome.testFile,
              code: readFileSync(join(workspace, outcome.testFile), "utf8"),
              caught: outcome.killed.map(describe),
              mutantsTotal: outcome.mutants.length,
            });
          } else {
            dropped += 1;
            droppedTests.push({
              functionId: outcome.functionId,
              testFile: outcome.testFile,
              reason:
                outcome.mutants.length === 0
                  ? "no mutants could be generated"
                  : `passed all ${outcome.mutants.length} mutants`,
            });
            rmSync(join(workspace, outcome.testFile), { force: true });
          }
        }
      }

      const data = buildReportData({
        generated: report.generated.length,
        passOnHead: runReport.passed,
        functionsMapped: functions.length,
        verifiedTests,
        dropped,
        failedBaseline,
        droppedTests,
        mocked,
        models: report.models,
        providerModels: report.models,
        truncated,
        budgetSkips,
        baselineFailures,
        usageByModel: report.models.length > 0 ? report.usageByModel : {},
        testRepairs: report.testRepairs.map((test) => ({
          ...test,
          runner_config_error: runnerConfigByTest.get(test.id) ?? null,
        })),
        skipped,
        generationAttempts: report.generationAttempts,
        retryCount: report.retryCount,
        usage: report.usage,
        durationMs: Date.now() - runStarted,
        headResults: runReport.results.map((test) => ({
          file: test.file,
          name: test.name,
          status: test.status,
          durationMs: test.durationMs,
        })),
        mutantVerdicts,
      });

      if (options.format === null) {
        const suffix = mocked ? " (mocked)" : "";
        const headSummary = `${report.generated.length} generated, ${runReport.passed} pass on head`;
        const repairAttempts = report.testRepairs.reduce(
          (count, test) => count + test.repair_attempts,
          0,
        );
        const repairPasses = report.testRepairs.reduce(
          (count, test) => count + test.repair_passes,
          0,
        );
        const repaired = report.testRepairs.filter((test) => test.repaired).length;
        const repairSummary =
          repairAttempts > 0
            ? `, ${repairAttempts} repair attempted, ${repairPasses} repair pass${repairPasses === 1 ? "" : "es"}, ${repaired} repaired`
            : "";
        const baselineSummary =
          failedBaseline > 0 ? `, ${failedBaseline} failed baseline` : "";
        process.stdout.write(
          options.noMutate
            ? `${headSummary}${repairSummary}${suffix}\n`
            : `${headSummary}, ${verified} verified, ${dropped} dropped${repairSummary}${baselineSummary}${suffix}\n`,
        );
        if (runReport.collectionErrors.length > 0) {
          process.stdout.write(
            `${runReport.collectionErrors.length} collection error(s)\n`,
          );
        }
        if (runnerConfigErrors > 0) {
          process.stdout.write(`${runnerConfigErrors} runner config error(s)\n`);
        }
        if (options.noMutate) {
          process.stdout.write("mutation stage skipped (--no-mutate)\n");
        }
        process.stdout.write(`${runLogLine(data.runLog)}\n`);
      } else {
        const text = renderReport(data, options.format);
        if (options.out === null) {
          process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
        } else {
          writeFileSync(resolve(options.out), text);
        }
      }
      runLog?.append(data.runLog);
      runLog?.close();
      const liveFailure =
        live && targets.length > 0 && report.generated.length === 0;
      if (liveFailure) {
        process.stderr.write(
          "live run generated zero tests; treating the run as failed\n",
        );
      }
      return runReport.ok &&
        report.failures.length === 0 &&
        failedBaseline === 0 &&
        !liveFailure
        ? 0
        : 1;
    } catch (error) {
      if (error instanceof OutOfMemoryError) {
        // The bounded child step ran out of heap; report it as the same
        // clear result instead of crashing.
        return emitRunFailure({
          failure: error.message,
          functionsMapped: functions.length,
          mocked,
          format: options.format,
          out: options.out,
          runLog,
          durationMs: Date.now() - runStarted,
          skipped,
        });
      }
      throw error;
    } finally {
      removeWorkspace(workspace);
    }
  }
  runLog?.close();

  const untested = usage
    .filter((entry) => !entry.tested)
    .map((entry) => entry.function.name)
    .sort();
  const names = untested.length > 0 ? untested.join(", ") : "none";
  process.stdout.write(
    `${usage.length} changed, ${untested.length} untested: ${names}\n`,
  );
  return 0;
}

const entry = process.argv[1];
if (entry !== undefined && isThisModule(entry)) {
  process.exitCode = await main(process.argv.slice(2));
}

/**
 * Whether `entry` is this module.
 *
 * npm installs the binary as a symlink (`node_modules/.bin/testgap`), so the
 * comparison must be made on real paths, not on the URL text.
 */
function isThisModule(entry: string): boolean {
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
