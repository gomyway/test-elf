/**
 * Runs the generated tests with Vitest on the PR head.
 *
 * The analysed tree is copied to a throwaway directory, the generated files
 * live inside that copy, and Vitest is spawned there with the JSON reporter
 * limited to those files. The copy keeps the real checkout untouched: no
 * Vitest cache, coverage output, report file or generated test lands in the
 * repository being analysed. The whole run has a hard timeout (120 s by
 * default).
 *
 * A test file that throws while it is being collected produces no assertion
 * results, so its suite failure is reported separately and makes the run not
 * okay; the caller must not treat "everything that did run passed" as success.
 */

import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import * as ts from "typescript";
import { maxOldSpaceMb } from "./config.js";
import { modulesDirectory, vitestBin } from "./deps.js";
import type { ChangedFunction } from "./functions.js";
import { mutateFunction, type Mutant } from "./mutate.js";
import { sandboxEnv, type Sandbox } from "./sandbox.js";

/** Default wall-clock limit for one Vitest run. */
export const DEFAULT_TIMEOUT_MS = 120_000;

const EXCLUDED_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
]);

const RUNNER_CONFIG = `import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [".testgap/**/*.testgap.test.ts"],
    environment: "node",
    // The sandbox keeps node_modules read-only; Vitest must not try to write
    // its result cache there.
    cache: false,
  },
});
`;

/** Outcome of one test case. */
export type TestStatus = "passed" | "failed" | "skipped";

/** One test case reported by Vitest. */
export interface TestResult {
  /** Test file, relative to the analysed root. */
  readonly file: string;
  /** Full test name, including enclosing `describe` blocks. */
  readonly name: string;
  readonly status: TestStatus;
  readonly durationMs: number;
  readonly failureMessages: readonly string[];
}

/** A test file that failed before producing any test result. */
export interface SuiteFailure {
  /** Test file, relative to the analysed root. */
  readonly file: string;
  readonly message: string;
}

/** Outcome of one Vitest run. */
export interface RunReport {
  readonly results: readonly TestResult[];
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  /** Files that failed to collect or whose suite errored. */
  readonly collectionErrors: readonly SuiteFailure[];
  /** Vitest exit code, or `null` when it was killed. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  /** Tail of Vitest's own output, useful when the report file is missing. */
  readonly output: string;
  /** True only when every file ran and every test passed. */
  readonly ok: boolean;
  /**
   * Set when the target package's own Vitest config could not be loaded; the
   * run is then a runner configuration error, not a test failure on head.
   */
  readonly runnerConfigError: string | null;
}

/** Options for one run. */
export interface RunOptions {
  /** Hard wall-clock limit. Default 120 s. */
  readonly timeoutMs?: number;
  /** Isolation mechanism for untrusted tests. Null means none is available. */
  readonly sandbox?: Sandbox | null;
  /**
   * Development escape hatch for trusted local runs. The action never sets
   * this: without a sandbox the run fails closed.
   */
  readonly allowUnsandboxed?: boolean;
}

/** Thrown when untrusted tests would run without an isolation mechanism. */
export class IsolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IsolationError";
  }
}

interface AssertionResult {
  readonly fullName?: string;
  readonly title?: string;
  readonly status?: string;
  readonly duration?: number;
  readonly failureMessages?: readonly string[];
}

interface SuiteResult {
  readonly name?: string;
  readonly status?: string;
  readonly message?: string;
  readonly assertionResults?: readonly AssertionResult[];
}

interface JsonReport {
  readonly success?: boolean;
  readonly testResults?: readonly SuiteResult[];
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function statusOf(value: string | undefined): TestStatus {
  if (value === "passed") {
    return "passed";
  }
  if (value === "skipped" || value === "pending" || value === "todo") {
    return "skipped";
  }
  return "failed";
}

function relativeFile(root: string, name: string | undefined): string {
  return name === undefined ? "" : toPosix(relative(root, name));
}

/**
 * Parses Vitest's JSON reporter output into flat per-test results plus the
 * suites that produced no results at all (collection failures).
 */
export function parseReport(
  raw: string,
  root: string,
): { results: TestResult[]; collectionErrors: SuiteFailure[] } {
  const report = JSON.parse(raw) as JsonReport;
  const results: TestResult[] = [];
  const collectionErrors: SuiteFailure[] = [];

  for (const suite of report.testResults ?? []) {
    const file = relativeFile(root, suite.name);
    const assertions = suite.assertionResults ?? [];
    const message = (suite.message ?? "").trim();
    if (assertions.length === 0) {
      if (suite.status === "failed" || message.length > 0) {
        collectionErrors.push({
          file,
          message: message.length > 0 ? message : "test file produced no results",
        });
      }
      continue;
    }
    for (const assertion of assertions) {
      results.push({
        file,
        name: assertion.fullName ?? assertion.title ?? "",
        status: statusOf(assertion.status),
        durationMs: assertion.duration ?? 0,
        failureMessages: assertion.failureMessages ?? [],
      });
    }
  }
  return { results, collectionErrors };
}


const TARGET_CONFIG_NAMES = [
  "vitest.config.ts",
  "vitest.config.mts",
  "vitest.config.js",
  "vitest.config.mjs",
  "vitest.config.cjs",
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.js",
  "vite.config.mjs",
] as const;

const WRAPPER_CONFIG = "vitest.testgap.config.mts";

/** Finds a Vitest or Vite config file inside one directory. */
function configIn(directory: string): string | null {
  for (const name of TARGET_CONFIG_NAMES) {
    const candidate = join(directory, name);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Finds the target package's own Vitest config inside the workspace: at the
 * workspace root first, then in a package nested under packages/<name>.
 */
export function findTargetConfig(workspace: string): string | null {
  const rootConfig = configIn(workspace);
  if (rootConfig !== null) {
    return rootConfig;
  }
  const packages = join(workspace, "packages");
  if (!existsSync(packages)) {
    return null;
  }
  for (const entry of readdirSync(packages, { withFileTypes: true })
    .filter((candidate) => candidate.isDirectory())
    .map((candidate) => candidate.name)
    .sort()) {
    const nested = configIn(join(packages, entry));
    if (nested !== null) {
      return nested;
    }
  }
  return null;
}

/**
 * Makes the target package resolvable by its own name from the workspace's
 * and the package's node_modules, so a config that imports its own package
 * loads inside the sandbox workspace.
 */
function linkSelfPackage(workspace: string, packageRoot: string): void {
  const packageJson = join(packageRoot, "package.json");
  if (!existsSync(packageJson)) {
    return;
  }
  let name: string | undefined;
  try {
    name = (JSON.parse(readFileSync(packageJson, "utf8")) as { name?: string }).name;
  } catch {
    return;
  }
  if (typeof name !== "string" || name.length === 0) {
    return;
  }
  const roots = new Set<string>([workspace, packageRoot]);
  for (const base of roots) {
    const nodeModules = join(base, "node_modules");
    mkdirSync(nodeModules, { recursive: true });
    const target = join(nodeModules, name);
    if (existsSync(target)) {
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    try {
      symlinkSync(packageRoot, target, "dir");
    } catch {
      // A self-link is best effort; Vitest reports a config error if it fails.
    }
  }
}

function writeWrapperConfig(workspace: string, targetConfig: string): void {
  const relativeConfig = toPosix(relative(workspace, targetConfig));
  const specifier = relativeConfig.startsWith(".")
    ? relativeConfig
    : `./${relativeConfig}`;
  const content = `import { defineConfig, mergeConfig } from "vitest/config";
import target from "${specifier}";

const base = mergeConfig((target ?? {}) as Record<string, unknown>, defineConfig({}));
const mergedTest = {
  ...((base as { test?: Record<string, unknown> }).test ?? {}),
};
// A projects-style config ignores the root test.include and only collects
// its projects' files, so drop test.projects and collect the generated
// .testgap test files directly.
delete mergedTest.projects;

export default {
  ...base,
  test: {
    ...mergedTest,
    include: ["**/.testgap/**/*.testgap.test.ts"],
    environment: "node",
    cache: false,
  },
};
`;
  writeFileSync(join(workspace, WRAPPER_CONFIG), content);
}

function configLoadError(output: string): string | null {
  const clean = output.replace(/\u001b\[[0-9;]*m/g, "");
  const lines = clean.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
  const configLine = lines.find((line) =>
    /(failed to load|error while loading|loading .*config|cannot find (module|package)|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|failed to resolve import)/i.test(line),
  );
  if (configLine !== undefined) {
    return `runner_config_error: ${configLine.slice(0, 500)}`;
  }
  return null;
}

/** Raised when a bounded, memory-heavy child step runs out of heap. */
export class OutOfMemoryError extends Error {
  constructor() {
    super("out of memory, repo too large");
    this.name = "OutOfMemoryError";
  }
}

/** Raised when the analysed project's dependencies cannot be installed. */
export class DependencyInstallError extends Error {
  constructor() {
    super("dependencies could not be installed");
    this.name = "DependencyInstallError";
  }
}

/** Outcome of installing the analysed project's dependencies. */
export type DependencyInstallOutcome =
  | "installed"
  | "no-package-json"
  | "failed";

/** Minimal spawnSync shape, injectable so tests can stub npm. */
export type SpawnSyncLike = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly encoding: "utf8";
    readonly timeout: number;
    readonly env: Record<string, string>;
  },
) => { readonly status: number | null };


/**
 * Installs the analysed project's own dependencies inside a throwaway
 * workspace.
 *
 * Real projects need them for their tsconfig (which often extends a shared
 * config package), for their type declarations and at test runtime. The
 * install never runs lifecycle scripts, and it passes --engine-strict=false
 * (and npm_config_engine_strict=false) so a repository's .npmrc engine pins
 * cannot block the install on this Node version. It only installs: the
 * workspace's `node_modules` is a real directory, never a symlink, so the
 * install can never write through a link into TestGap's own dependencies;
 * the tool's packages are linked separately once any install has finished.
 */
export function installProjectDependencies(
  workspace: string,
  spawn: SpawnSyncLike = spawnSync as unknown as SpawnSyncLike,
): DependencyInstallOutcome {
  if (!existsSync(join(workspace, "package.json"))) {
    return "no-package-json";
  }
  const env = {
    PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: workspace,
    npm_config_update_notifier: "false",
    npm_config_engine_strict: "false",
  };
  const options = {
    cwd: workspace,
    encoding: "utf8" as const,
    timeout: 300_000,
    env,
  };
  let install = spawn(
    "npm",
    ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--engine-strict=false"],
    options,
  );
  if (install.status !== 0) {
    // Real projects do not always ship a lockfile; resolve from package.json.
    install = spawn(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--engine-strict=false",
      ],
      options,
    );
  }
  if (install.status !== 0) {
    return "failed";
  }
  return "installed";
}

/**
 * Links the tool's own Vitest and TypeScript into the workspace's
 * `node_modules`, one package at a time, only when the target's own install
 * did not provide them.
 *
 * This runs only after any install has finished, and each link points at a
 * package inside TestGap's own install, so no install can write through a
 * link. The workspace's `node_modules` itself is always a real directory.
 */
function linkToolPackages(nodeModules: string): void {
  for (const name of ["vitest", "typescript"]) {
    const target = join(modulesDirectory(), name);
    if (!existsSync(target)) {
      continue;
    }
    const existing = join(nodeModules, name);
    if (existsSync(existing)) {
      // Keep the target repository's own installed package (and its
      // node_modules/.bin/vitest); the bundled copy is only a fallback.
      continue;
    }
    symlinkSync(target, existing, "dir");
  }
}

/**
 * The Vitest executable to run generated tests with: the target workspace's
 * own `node_modules/.bin/vitest` when present (preferring the nested target
 * package's own install), else TestGap's bundled Vitest.
 */
export function workspaceVitestBin(
  workspace: string,
  targetConfig: string | null = null,
): string {
  const candidates: string[] = [];
  if (targetConfig !== null) {
    const packageRoot = dirname(targetConfig);
    if (packageRoot !== workspace) {
      candidates.push(join(packageRoot, "node_modules", ".bin", "vitest"));
    }
  }
  candidates.push(join(workspace, "node_modules", ".bin", "vitest"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return vitestBin();
}

/**
 * Copies the analysed tree into a fresh throwaway workspace and installs the
 * project's own dependencies into it, so Vitest and the test imports resolve
 * without touching the original tree.
 *
 * The workspace's `node_modules` is a real directory, never a symlink: a
 * whole-directory link would let the project's install write through it and
 * empty TestGap's own dependencies. The project's install runs first, into
 * that real directory; only after it has finished are TestGap's vitest and
 * typescript linked in as individual packages.
 */
export function createWorkspace(
  root: string,
  spawn: SpawnSyncLike = spawnSync as unknown as SpawnSyncLike,
): string {
  const modules = modulesDirectory();
  if (!existsSync(modules)) {
    throw new Error("vitest is not installed for this package");
  }
  const workspace = mkdtempSync(join(tmpdir(), "testgap-run-"));
  cpSync(root, workspace, {
    recursive: true,
    filter: (source) => !EXCLUDED_DIRECTORIES.has(basename(source)),
  });
  const nodeModules = join(workspace, "node_modules");
  if (!existsSync(nodeModules)) {
    mkdirSync(nodeModules, { recursive: true });
  }
  if (installProjectDependencies(workspace, spawn) === "failed") {
    // Never generate tests into a broken workspace.
    rmSync(workspace, { recursive: true, force: true });
    throw new DependencyInstallError();
  }
  linkToolPackages(nodeModules);
  const targetConfig = findTargetConfig(workspace);
  if (targetConfig !== null) {
    linkSelfPackage(workspace, dirname(targetConfig));
    writeWrapperConfig(workspace, targetConfig);
  } else {
    writeFileSync(join(workspace, "vitest.runner.config.ts"), RUNNER_CONFIG);
  }
  return workspace;
}

/** Deletes a workspace created by `createWorkspace`. */
export function removeWorkspace(workspace: string): void {
  rmSync(workspace, { recursive: true, force: true });
}

/**
 * Runs the given generated test files inside an existing workspace.
 *
 * `files` are paths relative to the workspace; they are passed as Vitest
 * filters so only those files run.
 */
export function runInWorkspace(
  workspace: string,
  files: readonly string[],
  options: RunOptions = {},
): RunReport {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const targetConfig = findTargetConfig(workspace);
  const bin = workspaceVitestBin(workspace, targetConfig);
  if (!existsSync(bin)) {
    throw new Error("vitest is not installed for this package");
  }

  const sandbox = options.sandbox ?? null;
  if (sandbox === null && options.allowUnsandboxed !== true) {
    throw new IsolationError(
      "no isolation mechanism is available; refusing to run untrusted tests",
    );
  }

  const configFile = targetConfig === null ? "vitest.runner.config.ts" : WRAPPER_CONFIG;
  const reportFile = "vitest-report.json";
  const vitestArgs = [
    bin,
    "run",
    "--root",
    workspace,
    "--config",
    configFile,
    "--reporter=default",
    "--reporter=json",
    "--outputFile",
    reportFile,
    ...files,
  ];
  // The test run is the memory-heavy step, so it runs with a bounded heap:
  // exhaustion exits the child instead of crashing the tool, and that exit is
  // caught below and turned into the same clear out-of-memory result.
  const boundedArgs = [`--max-old-space-size=${maxOldSpaceMb()}`, ...vitestArgs];
  const invocation =
    sandbox === null
      ? { command: process.execPath, args: boundedArgs }
      : sandbox.build(workspace, process.execPath, boundedArgs);

  const result = spawnSync(invocation.command, invocation.args, {
    cwd: workspace,
    env: sandboxEnv(workspace),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });

  const timedOut =
    (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  const reportPath = join(workspace, reportFile);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (
    !timedOut &&
    result.status !== 0 &&
    (result.status === 134 ||
      /JavaScript heap out of memory|Reached heap limit/.test(output))
  ) {
    // Test Elf: keep the runner's own last words, so an abort that is not
    // really heap exhaustion can be told apart in the run log.
    process.stderr.write(
      `test runner exited with status ${result.status ?? "none"} signal ${result.signal ?? "none"}; last output:\n${output.slice(-2000)}\n`,
    );
    throw new OutOfMemoryError();
  }

  let results: TestResult[] = [];
  let collectionErrors: SuiteFailure[] = [];
  let runnerConfigError: string | null = null;
  if (!existsSync(reportPath) && !timedOut && targetConfig !== null && result.status !== 0) {
    runnerConfigError = configLoadError(output);
  }
  if (runnerConfigError === null && existsSync(reportPath)) {
    try {
      const parsed = parseReport(readFileSync(reportPath, "utf8"), workspace);
      results = parsed.results;
      collectionErrors = parsed.collectionErrors;
    } catch {
      collectionErrors = [
        {
          file: "",
          message: `could not parse the Vitest report: ${output.slice(-2_000)}`,
        },
      ];
    }
  } else if (runnerConfigError === null && !timedOut && result.status !== 0) {
    collectionErrors = [
      {
        file: "",
        message: `vitest exited with status ${result.status ?? "unknown"} without a report: ${output.slice(-2_000)}`,
      },
    ];
  }

  const passed = results.filter((entry) => entry.status === "passed").length;
  const failed = results.filter((entry) => entry.status === "failed").length;
  const skipped = results.filter((entry) => entry.status === "skipped").length;
  const ok =
    !timedOut &&
    result.status === 0 &&
    failed === 0 &&
    collectionErrors.length === 0 &&
    runnerConfigError === null;

  return {
    results,
    passed,
    failed,
    skipped,
    collectionErrors,
    exitCode: result.status,
    timedOut,
    output,
    ok,
    runnerConfigError,
  };
}

/**
 * Runs the given generated test files against `root` in a temporary copy.
 *
 * The copy is deleted before returning, whatever the outcome.
 */
export function runTests(
  root: string,
  files: readonly string[],
  options: RunOptions = {},
): RunReport {
  const workspace = createWorkspace(root);
  try {
    return runInWorkspace(workspace, files, options);
  } finally {
    removeWorkspace(workspace);
  }
}

/** A generated test file paired with the function it targets. */
export interface MutationEntry {
  readonly func: ChangedFunction;
  readonly testFile: string;
}

/** How many lines of baseline Vitest output are kept per failing file. */
export const BASELINE_OUTPUT_LINES = 40;

/** First lines of a failing baseline run's Vitest output. */
export function baselineOutputExcerpt(output: string): string {
  const clean = output.replace(/\u001b\[[0-9;]*m/g, "");
  return clean.split(/\r?\n/).slice(0, BASELINE_OUTPUT_LINES).join("\n");
}

/**
 * Deletes only the failing `it()`/`test()` cases named in the Vitest report
 * from a generated test file, leaving the rest untouched.
 */
export function pruneFailingTests(
  source: string,
  failingNames: readonly string[],
): { source: string; removed: string[] } {
  const failing = new Set(failingNames);
  const sourceFile = ts.createSourceFile(
    "testgap.test.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const removals: { start: number; end: number }[] = [];
  const removed: string[] = [];
  const callName = (node: ts.Expression): string | null => {
    if (ts.isIdentifier(node)) {
      return node.text;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression)
    ) {
      return `${node.expression.text}.${node.name.text}`;
    }
    return null;
  };
  const literalText = (node: ts.Expression | undefined): string | null => {
    if (node === undefined) {
      return null;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node.text;
    }
    return null;
  };
  const visitStatements = (
    statements: readonly ts.Statement[],
    describeTitles: readonly string[],
  ): void => {
    for (const statement of statements) {
      if (!ts.isExpressionStatement(statement)) {
        continue;
      }
      const call = statement.expression;
      if (!ts.isCallExpression(call)) {
        continue;
      }
      const name = callName(call.expression);
      if (name === null) {
        continue;
      }
      const title = literalText(call.arguments[0]);
      if (title === null) {
        continue;
      }
      const fullName = [...describeTitles, title].join(" > ");
      if (name === "it" || name === "test") {
        if (failing.has(fullName)) {
          removals.push({
            start: statement.getFullStart(),
            end: statement.getEnd(),
          });
          removed.push(fullName);
        }
      } else if (name === "describe") {
        const body = call.arguments[1];
        if (
          body !== undefined &&
          (ts.isArrowFunction(body) || ts.isFunctionExpression(body)) &&
          ts.isBlock(body.body)
        ) {
          visitStatements(body.body.statements, [...describeTitles, title]);
        }
      }
    }
  };
  visitStatements(sourceFile.statements, []);
  if (removals.length === 0) {
    return { source, removed: [] };
  }
  let updated = source;
  for (const range of removals.sort((left, right) => right.start - left.start)) {
    updated = updated.slice(0, range.start) + updated.slice(range.end);
  }
  return { source: updated, removed };
}

/** Result of checking one generated test file against its function's mutants. */
export interface MutationOutcome {
  readonly functionId: string;
  readonly testFile: string;
  /** Whether the test passed on the unmutated module. */
  readonly baselinePassed: boolean;
  /** Failing it() cases removed from the file before the baseline passed. */
  readonly pruned?: readonly string[];
  /** First lines of the baseline Vitest output, when the baseline failed. */
  readonly baselineOutput?: string;
  readonly mutants: readonly Mutant[];
  /** Mutants the test caught (it failed on them). */
  readonly killed: readonly string[];
  /** Mutants the test did not catch (it still passed). */
  readonly survived: readonly string[];
  /** True when the test passed on head and failed on at least one mutant. */
  readonly verified: boolean;
  /** Mutant runs that could not be evaluated at all. */
  readonly errors: readonly string[];
  /** Set when the target Vitest config could not be loaded. */
  readonly runnerConfigError: string | null;
}

/**
 * Checks each generated test against the mutants of its target function inside
 * an existing workspace, restoring the module after every mutant.
 *
 * Each file is first run on the unmutated module. Only a file whose baseline
 * run passes can earn a kill; a file that fails on the unchanged head is
 * reported as a failed baseline and never checked against mutants, so a broken
 * test cannot be mistaken for a bug-catching one. A test that passes on every
 * mutant is vacuous and must be dropped by the caller.
 */
export function verifyInWorkspace(
  workspace: string,
  entries: readonly MutationEntry[],
  options: RunOptions = {},
): MutationOutcome[] {
  const outcomes: MutationOutcome[] = [];
  for (const entry of entries) {
    const modulePath = join(workspace, entry.func.file);
    const original = readFileSync(modulePath, "utf8");

    let baseline: RunReport;
    try {
      baseline = runInWorkspace(workspace, [entry.testFile], options);
    } catch (error) {
      // Test Elf: a drafted test that exhausts the bounded heap on head (for
      // example an endless loop in the changed code) fails on head and is
      // dropped, instead of failing the whole run.
      if (!(error instanceof OutOfMemoryError)) throw error;
      outcomes.push({
        functionId: entry.func.id,
        testFile: entry.testFile,
        baselinePassed: false,
        mutants: [],
        killed: [],
        survived: [],
        verified: false,
        errors: ["ran out of memory on the pull request head (the test likely drives the code into an endless loop)"],
        runnerConfigError: null,
      });
      continue;
    }
    if (baseline.runnerConfigError !== null) {
      outcomes.push({
        functionId: entry.func.id,
        testFile: entry.testFile,
        baselinePassed: false,
        mutants: [],
        killed: [],
        survived: [],
        verified: false,
        errors: [],
        runnerConfigError: baseline.runnerConfigError,
      });
      continue;
    }
    const originalOutput = baseline.output;
    let pruned: string[] = [];
    const initiallyPassed =
      baseline.ok && baseline.passed > 0 && baseline.failed === 0;
    if (!initiallyPassed && baseline.failed > 0) {
      // Delete only the failing it() cases named in the report, then re-run;
      // the passing remainder goes on to the mutation check.
      const failingNames = baseline.results
        .filter((result) => result.status === "failed")
        .map((result) => result.name);
      const testPath = join(workspace, entry.testFile);
      const result = pruneFailingTests(readFileSync(testPath, "utf8"), failingNames);
      if (result.removed.length > 0) {
        writeFileSync(testPath, result.source);
        pruned = result.removed;
        baseline = runInWorkspace(workspace, [entry.testFile], options);
        if (baseline.runnerConfigError !== null) {
          outcomes.push({
            functionId: entry.func.id,
            testFile: entry.testFile,
            baselinePassed: false,
            ...(pruned.length > 0 ? { pruned } : {}),
            mutants: [],
            killed: [],
            survived: [],
            verified: false,
            errors: [],
            runnerConfigError: baseline.runnerConfigError,
          });
          continue;
        }
      }
    }
    const baselinePassed =
      baseline.ok && baseline.passed > 0 && baseline.failed === 0;
    if (!baselinePassed) {
      outcomes.push({
        functionId: entry.func.id,
        testFile: entry.testFile,
        baselinePassed: false,
        ...(pruned.length > 0 ? { pruned } : {}),
        baselineOutput: baselineOutputExcerpt(originalOutput),
        mutants: [],
        killed: [],
        survived: [],
        verified: false,
        errors: baseline.collectionErrors.map((failure) => failure.message),
        runnerConfigError: null,
      });
      continue;
    }

    const mutants = mutateFunction(original, entry.func);
    const killed: string[] = [];
    const survived: string[] = [];
    const errors: string[] = [];

    for (const mutant of mutants) {
      writeFileSync(modulePath, mutant.mutatedSource);
      try {
        const report = runInWorkspace(workspace, [entry.testFile], options);
        if (report.failed > 0) {
          killed.push(mutant.id);
        } else if (!report.ok) {
          const message =
            report.collectionErrors[0]?.message ??
            (report.timedOut ? "run timed out" : "mutant run failed");
          errors.push(`${mutant.id}: ${message}`);
        } else {
          survived.push(mutant.id);
        }
      } catch (error) {
        // Test Elf: an endless loop under a mutant is recorded as an error,
        // not counted as a kill.
        if (!(error instanceof OutOfMemoryError)) throw error;
        errors.push(`${mutant.id}: ran out of memory`);
      } finally {
        writeFileSync(modulePath, original);
      }
    }

    outcomes.push({
      functionId: entry.func.id,
      testFile: entry.testFile,
      baselinePassed: true,
      ...(pruned.length > 0 ? { pruned } : {}),
      mutants,
      killed,
      survived,
      verified: killed.length > 0,
      errors,
      runnerConfigError: null,
    });
  }
  return outcomes;
}

/** Convenience wrapper around `verifyInWorkspace` that owns its workspace. */
export function verifyGeneratedTests(
  root: string,
  entries: readonly MutationEntry[],
  options: RunOptions = {},
): MutationOutcome[] {
  const workspace = createWorkspace(root);
  try {
    return verifyInWorkspace(workspace, entries, options);
  } finally {
    removeWorkspace(workspace);
  }
}
