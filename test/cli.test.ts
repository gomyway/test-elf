import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const temporaryRoots: string[] = [];
let savedKey: string | undefined;
let savedUnsandboxed: string | undefined;
let stdoutChunks: string[];
let stderrChunks: string[];

beforeEach(() => {
  savedKey = process.env["TEST_ELF_MODEL_API_KEY"];
  savedUnsandboxed = process.env["TESTGAP_ALLOW_UNSANDBOXED_TESTS"];
  process.env["TEST_ELF_MODEL_API_KEY"] = "placeholder-not-real";
  // Trusted unit tests only: the CLI refuses untrusted runs without bwrap.
  process.env["TESTGAP_ALLOW_UNSANDBOXED_TESTS"] = "1";
  stdoutChunks = [];
  stderrChunks = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    stdoutChunks.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    stderrChunks.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  if (savedKey === undefined) {
    delete process.env["TEST_ELF_MODEL_API_KEY"];
  } else {
    process.env["TEST_ELF_MODEL_API_KEY"] = savedKey;
  }
  if (savedUnsandboxed === undefined) {
    delete process.env["TESTGAP_ALLOW_UNSANDBOXED_TESTS"];
  } else {
    process.env["TESTGAP_ALLOW_UNSANDBOXED_TESTS"] = savedUnsandboxed;
  }
  vi.restoreAllMocks();
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

const MATH_SOURCE =
  "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

const MATH_DIFF = [
  "diff --git a/src/math.ts b/src/math.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/src/math.ts",
  "@@ -0,0 +1,3 @@",
  "+export function add(a: number, b: number): number {",
  "+  return a + b;",
  "+}",
  "",
].join("\n");

const SENTINEL_TEST = [
  'import { expect, it } from "vitest";',
  'it("sentinel passes", () => {',
  "  expect(1).toBe(1);",
  "});",
  "",
].join("\n");

function chatResponse(content: string): unknown {
  return {
    model: "accounts/fireworks/models/llama-v3p1-8b-instruct",
    choices: [{ message: { role: "assistant", content } }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  };
}

function makeProject(testContent: string): {
  root: string;
  diffPath: string;
  mockPath: string;
} {
  const root = mkdtempSync(join(tmpdir(), "testgap-cli-"));
  temporaryRoots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".testgap"), { recursive: true });
  writeFileSync(join(root, "src/math.ts"), MATH_SOURCE);
  writeFileSync(join(root, ".testgap/sentinel.testgap.test.ts"), SENTINEL_TEST);
  const diffPath = join(root, "pr.diff");
  writeFileSync(diffPath, MATH_DIFF);
  const mockPath = join(root, "mock.json");
  writeFileSync(
    mockPath,
    JSON.stringify({ responses: [chatResponse(testContent)] }),
  );
  return { root, diffPath, mockPath };
}

const stdout = (): string => stdoutChunks.join("");
const stderr = (): string => stderrChunks.join("");

describe("cli entry", () => {
  it("prints help and exits 0", async () => {
    const code = await main(["--help"]);

    expect(code).toBe(0);
    expect(stdout()).toContain("usage: testgap");
    expect(stdout()).toContain("--base <ref>");
  });

  it(
    "runs mocked without any API key",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const passing = [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const { root, diffPath, mockPath } = makeProject(passing);

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain("1 verified");
    },
    120_000,
  );
});

describe("cli run resilience", () => {
  it(
    "keeps the run-log lines written before a crash",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const savedRunLog = process.env["TESTGAP_RUN_LOG"];
      const logTarget = join(tmpdir(), "testgap-crash-runlog.jsonl");
      writeFileSync(logTarget, "");
      process.env["TESTGAP_RUN_LOG"] = logTarget;
      const passing = [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const { diffPath, mockPath } = makeProject(passing);
      // A root that does not exist makes the workspace copy crash mid-run,
      // after the start line has been written.
      const missingRoot = join(tmpdir(), "testgap-missing-root");

      try {
        await expect(
          main([
            "run",
            "--diff",
            diffPath,
            "--root",
            missingRoot,
            "--mock",
            mockPath,
          ]),
        ).rejects.toThrow();

        const lines = readFileSync(logTarget, "utf8")
          .split("\n")
          .filter((line) => line.length > 0);
        expect(lines.length).toBeGreaterThan(0);
        expect(JSON.parse(lines[0] ?? "")).toMatchObject({
          event: "start",
          command: "run",
        });
      } finally {
        if (savedRunLog === undefined) {
          delete process.env["TESTGAP_RUN_LOG"];
        } else {
          process.env["TESTGAP_RUN_LOG"] = savedRunLog;
        }
        rmSync(logTarget, { force: true });
      }
    },
    120_000,
  );

  it(
    "stops with the out of memory, repo too large result on an oversized repo",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const savedRunLog = process.env["TESTGAP_RUN_LOG"];
      const savedLimit = process.env["TESTGAP_MAX_TRACKED_FILES"];
      const logTarget = join(tmpdir(), "testgap-oversize-runlog.jsonl");
      writeFileSync(logTarget, "");
      process.env["TESTGAP_RUN_LOG"] = logTarget;
      process.env["TESTGAP_MAX_TRACKED_FILES"] = "3";
      // A real git repository with more tracked files than the limit.
      const repo = mkdtempSync(join(tmpdir(), "testgap-oversize-"));
      temporaryRoots.push(repo);
      try {
        const { execFileSync } = await import("node:child_process");
        mkdirSync(join(repo, "src"), { recursive: true });
        for (let i = 0; i < 4; i += 1) {
          writeFileSync(
            join(repo, "src", `file${i}.ts`),
            "export const marker" + i + " = " + i + ";\n",
          );
        }
        execFileSync("git", ["init", "--quiet"], { cwd: repo });
        execFileSync("git", ["add", "-A"], { cwd: repo });
        execFileSync(
          "git",
          ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "x"],
          { cwd: repo },
        );

        const passing = [
          'import { expect, it } from "vitest";',
          "",
          'it("passes", () => {',
          "  expect(1).toBe(1);",
          "});",
          "",
        ].join("\n");
        const { diffPath, mockPath } = makeProject(passing);

        const code = await main([
          "run",
          "--diff",
          diffPath,
          "--root",
          repo,
          "--mock",
          mockPath,
        ]);

        expect(code).toBe(1);
        expect(stderr()).toContain("out of memory, repo too large");
        expect(stdout()).not.toContain("wrote ");
        const logLine = stdout()
          .split("\n")
          .find((line) => line.startsWith("{"));
        expect(JSON.parse(logLine ?? "{}")).toMatchObject({
          failure: "out of memory, repo too large: 4 tracked files (limit 3)",
          testsGenerated: 0,
        });
        const fileLines = readFileSync(logTarget, "utf8")
          .split("\n")
          .filter((line) => line.length > 0);
        expect(fileLines).toHaveLength(2);
        expect(JSON.parse(fileLines[0] ?? "")).toMatchObject({
          event: "start",
          command: "run",
        });
        expect(JSON.parse(fileLines[1] ?? "")).toMatchObject({
          failure: "out of memory, repo too large: 4 tracked files (limit 3)",
        });
      } finally {
        if (savedRunLog === undefined) {
          delete process.env["TESTGAP_RUN_LOG"];
        } else {
          process.env["TESTGAP_RUN_LOG"] = savedRunLog;
        }
        if (savedLimit === undefined) {
          delete process.env["TESTGAP_MAX_TRACKED_FILES"];
        } else {
          process.env["TESTGAP_MAX_TRACKED_FILES"] = savedLimit;
        }
        rmSync(logTarget, { force: true });
      }
    },
    120_000,
  );
});

describe("cli run dependency install", () => {
  const PASSING_ADD = [
    'import { expect, it } from "vitest";',
    'import { add } from "../src/math.js";',
    "",
    'it("adds", () => {',
    "  expect(add(1, 2)).toBe(3);",
    "});",
    "",
  ].join("\n");

  it(
    "stops before any model call when workspace dependencies cannot be installed",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const { root, diffPath, mockPath } = makeProject(PASSING_ADD);
      // An unparsable package.json makes npm ci and npm install fail fast
      // without any network access.
      writeFileSync(join(root, "package.json"), "{ not json\n");

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(1);
      expect(stdout()).not.toContain("wrote ");
      expect(stderr()).toContain("dependencies could not be installed");
      const logLine = stdout()
        .split("\n")
        .find((line) => line.startsWith("{"));
      expect(JSON.parse(logLine ?? "{}")).toMatchObject({
        failure: "dependencies could not be installed",
        testsGenerated: 0,
        functionsMapped: 1,
      });
    },
    120_000,
  );

  it(
    "records the dependency failure in the report as well",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const { root, diffPath, mockPath } = makeProject(PASSING_ADD);
      writeFileSync(join(root, "package.json"), "{ not json\n");

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
        "--format",
        "json",
      ]);

      expect(code).toBe(1);
      const report = JSON.parse(stdout()) as {
        failure?: string;
        runLog?: { failure?: string; testsGenerated?: number };
      };
      expect(report.failure).toBe("dependencies could not be installed");
      expect(report.runLog?.failure).toBe("dependencies could not be installed");
      expect(report.runLog?.testsGenerated).toBe(0);
    },
    120_000,
  );
});

describe("cli run target selection", () => {
  it(
    "tests a changed private function through its exported caller",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const source = [
        "export function pub(a: number, b: number): number {",
        "  return pubImpl(a, b);",
        "}",
        "",
        "const pubImpl = (a: number, b: number): number => a + b;",
        "",
      ].join("\n");
      const root = mkdtempSync(join(tmpdir(), "testgap-cli-"));
      temporaryRoots.push(root);
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/math.ts"), source);
      const diffPath = join(root, "pr.diff");
      const lines = source.trimEnd().split("\n");
      writeFileSync(
        diffPath,
        [
          "diff --git a/src/math.ts b/src/math.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/src/math.ts",
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((line) => `+${line}`),
          "",
        ].join("\n"),
      );
      const pubTest = [
        'import { describe, expect, it } from "vitest";',
        'import { pub } from "../src/math.js";',
        "",
        'describe("pub", () => {',
        '  it("adds through the exported caller", () => {',
        "    expect(pub(1, 2)).toBe(3);",
        "  });",
        "});",
        "",
      ].join("\n");
      const mockPath = join(root, "mock.json");
      writeFileSync(
        mockPath,
        JSON.stringify({ responses: [chatResponse(pubTest)] }),
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(0);
      // The private arrow is tested through the exported caller that calls
      // it: the caller goes to the model, the private one is never skipped
      // and never gets its own test file.
      expect(stdout()).toContain(
        "testing src/math.ts#pubImpl through exported caller src/math.ts#pub",
      );
      expect(stdout()).not.toContain("skipped src/math.ts#pubImpl");
      expect(stdout()).not.toContain("wrote .testgap/pubImpl");
      expect(stdout()).toContain("1 generated");
      const logLine = stdout()
        .split("\n")
        .find((line) => line.startsWith("{"));
      expect(JSON.parse(logLine ?? "{}")).toMatchObject({
        skipped: [],
        tests: [{ id: "src/math.ts#pub", repair_attempts: 0 }],
      });
    },
    120_000,
  );

  it(
    "skips a private function with no exported caller and records the reason",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const source = [
        "export function pub(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "const orphan = (a: number): number => a - 1;",
        "",
      ].join("\n");
      const root = mkdtempSync(join(tmpdir(), "testgap-cli-"));
      temporaryRoots.push(root);
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/math.ts"), source);
      const diffPath = join(root, "pr.diff");
      const lines = source.trimEnd().split("\n");
      writeFileSync(
        diffPath,
        [
          "diff --git a/src/math.ts b/src/math.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/src/math.ts",
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((line) => `+${line}`),
          "",
        ].join("\n"),
      );
      const pubTest = [
        'import { describe, expect, it } from "vitest";',
        'import { pub } from "../src/math.js";',
        "",
        'describe("pub", () => {',
        '  it("adds", () => {',
        "    expect(pub(1, 2)).toBe(3);",
        "  });",
        "});",
        "",
      ].join("\n");
      const mockPath = join(root, "mock.json");
      writeFileSync(
        mockPath,
        JSON.stringify({ responses: [chatResponse(pubTest)] }),
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain("skipped src/math.ts#orphan (private)");
      expect(stdout()).not.toContain("wrote .testgap/orphan");
      expect(stdout()).toContain("1 generated");
      const logLine = stdout()
        .split("\n")
        .find((line) => line.startsWith("{"));
      expect(JSON.parse(logLine ?? "{}")).toMatchObject({
        skipped: [{ id: "src/math.ts#orphan", skip_reason: "private" }],
      });
    },
    120_000,
  );
});

describe("cli run skips", () => {
  it(
    "prints and records why a tested function is not sent to the model",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const source = [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "export function sub(a: number, b: number): number {",
        "  return a - b;",
        "}",
        "",
      ].join("\n");
      const existingTest = [
        'import { expect, it } from "vitest";',
        'import { add } from "./math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const root = mkdtempSync(join(tmpdir(), "testgap-cli-"));
      temporaryRoots.push(root);
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/math.ts"), source);
      writeFileSync(join(root, "src/math.test.ts"), existingTest);
      const diffPath = join(root, "pr.diff");
      const lines = source.trimEnd().split("\n");
      writeFileSync(
        diffPath,
        [
          "diff --git a/src/math.ts b/src/math.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/src/math.ts",
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((line) => `+${line}`),
          "",
        ].join("\n"),
      );
      const subTest = [
        'import { describe, expect, it } from "vitest";',
        'import { sub } from "../src/math.js";',
        "",
        'describe("sub", () => {',
        '  it("subtracts", () => {',
        "    expect(sub(3, 1)).toBe(2);",
        "  });",
        "});",
        "",
      ].join("\n");
      const mockPath = join(root, "mock.json");
      writeFileSync(
        mockPath,
        JSON.stringify({ responses: [chatResponse(subTest)] }),
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain("skipped src/math.ts#add (tested)");
      const logLine = stdout()
        .split("\n")
        .find((line) => line.startsWith("{"));
      expect(JSON.parse(logLine ?? "{}")).toMatchObject({
        skipped: [{ id: "src/math.ts#add", skip_reason: "tested" }],
      });
    },
    120_000,
  );

  it(
    "prints and records the max-functions skip reason",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const source = [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "export function sub(a: number, b: number): number {",
        "  return a - b;",
        "}",
        "",
      ].join("\n");
      const root = mkdtempSync(join(tmpdir(), "testgap-cli-"));
      temporaryRoots.push(root);
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/math.ts"), source);
      const diffPath = join(root, "pr.diff");
      const lines = source.trimEnd().split("\n");
      writeFileSync(
        diffPath,
        [
          "diff --git a/src/math.ts b/src/math.ts",
          "new file mode 100644",
          "--- /dev/null",
          "+++ b/src/math.ts",
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((line) => `+${line}`),
          "",
        ].join("\n"),
      );
      const addTest = [
        'import { describe, expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'describe("add", () => {',
        '  it("adds", () => {',
        "    expect(add(1, 2)).toBe(3);",
        "  });",
        "});",
        "",
      ].join("\n");
      const mockPath = join(root, "mock.json");
      writeFileSync(
        mockPath,
        JSON.stringify({ responses: [chatResponse(addTest)] }),
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
        "--max-functions",
        "1",
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain("skipped src/math.ts#sub (max-functions)");
      const logLine = stdout()
        .split("\n")
        .find((line) => line.startsWith("{"));
      expect(JSON.parse(logLine ?? "{}")).toMatchObject({
        skipped: [{ id: "src/math.ts#sub", skip_reason: "max-functions" }],
      });
    },
    120_000,
  );
});

describe("cli run repair", () => {
  it(
    "repairs a type error once in mock mode with a canned repair",
    async () => {
      delete process.env["TEST_ELF_MODEL_API_KEY"];
      const broken = [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  const wrong: string = add(1, 2);",
        '  expect(wrong).toBe("3");',
        "});",
        "",
      ].join("\n");
      const fixed = [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const { root, diffPath, mockPath } = makeProject(broken);
      writeFileSync(
        mockPath,
        JSON.stringify({
          responses: [chatResponse(broken), chatResponse(fixed)],
        }),
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain(
        "1 repair attempted, 1 repair pass, 1 repaired",
      );
      expect(stdout()).toContain("1 verified");
      const logLine = stdout()
        .split("\n")
        .find((line) => line.startsWith("{"));
      expect(logLine).toBeDefined();
      expect(JSON.parse(logLine ?? "{}")).toMatchObject({
        repairAttempts: 1,
        repaired: 1,
        tests: [
          { id: "src/math.ts#add", repair_attempts: 1, repaired: true },
        ],
      });
    },
    120_000,
  );
});

describe("cli run", () => {
  it(
    "retries an empty length stop once with a larger budget and counts length stops",
    async () => {
      const passing = [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const { root, diffPath, mockPath } = makeProject(passing);
      const model = "accounts/fireworks/models/llama-v3p1-8b-instruct";
      writeFileSync(
        mockPath,
        JSON.stringify({
          responses: [
            {
              model,
              choices: [
                { message: { role: "assistant", content: "" }, finish_reason: "length" },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 2048, total_tokens: 2058 },
            },
            {
              model,
              choices: [
                { message: { role: "assistant", content: passing }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
            },
          ],
        }),
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
        "--no-mutate",
        "--format",
        "json",
      ]);

      expect(code).toBe(0);
      const report = JSON.parse(stdout()) as {
        summary: { generated: number };
        runLog: {
          retry_count: number;
          length_stops: number;
          tokens: number;
          attempts: { finish_reason: string | null }[];
        };
      };
      expect(report.summary.generated).toBe(1);
      expect(report.runLog.retry_count).toBe(1);
      expect(report.runLog.length_stops).toBe(1);
      expect(report.runLog.tokens).toBe(2078);
      expect(report.runLog.attempts.map((attempt) => attempt.finish_reason)).toEqual([
        "length",
        "stop",
      ]);
      expect(stderr()).toContain(
        "retrying once with max_tokens=32768 (already at the cap) and low reasoning effort",
      );
    },
    120_000,
  );

  it(
    "leaves the analysed tree byte-for-byte unchanged",
    async () => {
      const passing = [
        'import { describe, expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'describe("add", () => {',
        '  it("adds", () => {',
        "    expect(add(1, 2)).toBe(3);",
        "  });",
        "});",
        "",
      ].join("\n");
      const { root, diffPath, mockPath } = makeProject(passing);
      const sentinelBefore = readFileSync(
        join(root, ".testgap/sentinel.testgap.test.ts"),
        "utf8",
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain(
        "1 generated, 1 pass on head, 1 verified, 0 dropped (mocked)",
      );
      expect(stdout()).toContain("PASSED .testgap/add.testgap.test.ts");
      expect(stdout()).toContain("MUTANT KILLED src/math.ts#add#");

      // The sentinel and the rest of the tree are exactly as before: no
      // generated file and no Vitest artifact landed in the analysed root.
      expect(
        readFileSync(join(root, ".testgap/sentinel.testgap.test.ts"), "utf8"),
      ).toBe(sentinelBefore);
      expect(readdirSync(join(root, ".testgap"))).toEqual([
        "sentinel.testgap.test.ts",
      ]);
      expect(existsSync(join(root, ".testgap/add.testgap.test.ts"))).toBe(false);
      expect(existsSync(join(root, "vitest-report.json"))).toBe(false);
      expect(existsSync(join(root, "node_modules"))).toBe(false);
    },
    120_000,
  );

  it(
    "propagates a collection error with a diagnostic and a nonzero exit",
    async () => {
      const { root, diffPath, mockPath } = makeProject(
        'throw new Error("boom at collection");\n',
      );

      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
        "--no-mutate",
      ]);

      expect(code).toBe(1);
      expect(stderr()).toContain("ERROR .testgap/add.testgap.test.ts");
      expect(stderr()).toContain("boom at collection");
      expect(stdout()).toContain("0 pass on head (mocked)");
      expect(stdout()).toContain("1 collection error(s)");
    },
    120_000,
  );

  it(
    "does not verify a failing baseline and keeps a healthy sibling verified",
    async () => {
      const source = [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
        "",
        "export function sub(a: number, b: number): number {",
        "  return a - b;",
        "}",
        "",
      ].join("\n");
      const diff = [
        "diff --git a/src/math.ts b/src/math.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/src/math.ts",
        "@@ -0,0 +1,7 @@",
        "+export function add(a: number, b: number): number {",
        "+  return a + b;",
        "+}",
        "+",
        "+export function sub(a: number, b: number): number {",
        "+  return a - b;",
        "+}",
        "",
      ].join("\n");
      const healthy = [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const wrong = [
        'import { expect, it } from "vitest";',
        'import { sub } from "../src/math.js";',
        "",
        'it("expects the wrong value", () => {',
        "  expect(sub(5, 3)).toBe(99);",
        "});",
        "",
      ].join("\n");

      const root = mkdtempSync(join(tmpdir(), "testgap-cli-"));
      temporaryRoots.push(root);
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src/math.ts"), source);
      const diffPath = join(root, "pr.diff");
      writeFileSync(diffPath, diff);
      const mockPath = join(root, "mock.json");
      writeFileSync(
        mockPath,
        JSON.stringify({
          responses: [chatResponse(healthy), chatResponse(wrong)],
        }),
      );

      const logPath = join(root, "run-log.jsonl");
      writeFileSync(logPath, "");
      const savedRunLog = process.env["TESTGAP_RUN_LOG"];
      process.env["TESTGAP_RUN_LOG"] = logPath;
      let code: number;
      try {
        code = await main([
          "run",
          "--diff",
          diffPath,
          "--root",
          root,
          "--mock",
          mockPath,
        ]);
      } finally {
        if (savedRunLog === undefined) {
          delete process.env["TESTGAP_RUN_LOG"];
        } else {
          process.env["TESTGAP_RUN_LOG"] = savedRunLog;
        }
      }

      expect(code).toBe(1);
      expect(stdout()).toContain(
        "2 generated, 1 pass on head, 1 verified, 0 dropped, 1 failed baseline (mocked)",
      );
      expect(stdout()).toContain("MUTANT KILLED src/math.ts#add#");
      expect(stdout()).not.toContain("#sub#m");
      expect(stderr()).toContain(
        "ERROR baseline .testgap/sub.testgap.test.ts",
      );

      const events = readFileSync(logPath, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const baselineEvent = events.find((entry) => entry["event"] === "baseline");
      expect(baselineEvent?.["file"]).toBe(".testgap/sub.testgap.test.ts");
      expect(String(baselineEvent?.["output"])).toContain("expected 2 to be 99");
      const finalEntry = events[events.length - 1] as {
        baseline_failures?: { file: string; output: string }[];
      };
      expect(finalEntry.baseline_failures).toHaveLength(1);
      expect(finalEntry.baseline_failures?.[0]?.output).toContain(
        "expected 2 to be 99",
      );
    },
    120_000,
  );

  it(
    "runs with a scripted mock responder module",
    async () => {
      const { root, diffPath } = makeProject("");
      const code = await main([
        "run",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        join(repoRoot, "scripts/mock-responder.mjs"),
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain("1 generated, 1 pass on head");
      expect(stdout()).toContain("0 verified, 1 dropped (mocked)");
    },
    120_000,
  );

  it(
    "generate still writes into the analysed tree",
    async () => {
      const passing = [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n");
      const { root, diffPath, mockPath } = makeProject(passing);
      symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");

      const code = await main([
        "generate",
        "--diff",
        diffPath,
        "--root",
        root,
        "--mock",
        mockPath,
      ]);

      expect(code).toBe(0);
      expect(stdout()).toContain("1 generated, 0 failed (mocked)");
      expect(existsSync(join(root, ".testgap/add.testgap.test.ts"))).toBe(true);
    },
    120_000,
  );
});

describe("cli strict live runs", () => {
  it(
    "refuses a live run with no explicit model",
    async () => {
      delete process.env["TESTGAP_MODEL"];
      const { root, diffPath } = makeProject("");

      const code = await main(["run", "--diff", diffPath, "--root", root]);

      expect(code).toBe(2);
      expect(stderr()).toContain("no model configured");
    },
    60_000,
  );

  it(
    "stops with the HTTP status when the auto probe is rejected",
    async () => {
      delete process.env["TESTGAP_MODEL"];
      const fetchMock = vi.fn(
        async () => new Response("Model not found", { status: 404 }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const { root, diffPath } = makeProject("");
      try {
        const code = await main([
          "run",
          "--diff",
          diffPath,
          "--root",
          root,
          "--model",
          "auto",
        ]);

        expect(code).toBe(1);
        expect(stderr()).toContain('model probe for "auto" failed: HTTP 404');
        expect(fetchMock).toHaveBeenCalledTimes(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
    60_000,
  );
});

describe("cli auto probe", () => {
  it(
    "passes the probe on 200 empty text with finish_reason length and logs the reported model",
    async () => {
      delete process.env["TESTGAP_MODEL"];
      const bodies: { max_tokens: number; model: string }[] = [];
      let call = 0;
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")) as { max_tokens: number; model: string });
        call += 1;
        if (call === 1) {
          return new Response(
            JSON.stringify({
              model: "accounts/fireworks/models/provider-auto",
              choices: [
                { message: { role: "assistant", content: "" }, finish_reason: "length" },
              ],
              usage: { prompt_tokens: 5, completion_tokens: 1024, total_tokens: 1029 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("Model not found", { status: 404 });
      });
      vi.stubGlobal("fetch", fetchMock);
      const { root, diffPath } = makeProject("");
      try {
        const code = await main([
          "run",
          "--diff",
          diffPath,
          "--root",
          root,
          "--model",
          "auto",
        ]);

        expect(code).toBe(1);
        expect(stderr()).toContain(
          "model probe ok: provider reported accounts/fireworks/models/provider-auto",
        );
        expect(stderr()).toContain("HTTP 404");
        expect(bodies[0]?.max_tokens).toBe(1024);
        expect(bodies[0]?.model).toBe("auto");
      } finally {
        vi.unstubAllGlobals();
      }
    },
    60_000,
  );
});
