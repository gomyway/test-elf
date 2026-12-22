import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { modulesDirectory, vitestBin } from "../src/deps.js";
import { extractFunctions, type ChangedFunction } from "../src/functions.js";
import {
  createWorkspace,
  DependencyInstallError,
  installProjectDependencies,
  parseReport,
  pruneFailingTests,
  removeWorkspace,
  runTests,
  verifyInWorkspace,
  workspaceVitestBin,
  type SpawnSyncLike,
} from "../src/runner.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

function makeRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "testgap-root-"));
  temporaryRoots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

const MATH_MODULE =
  "export function add(a: number, b: number): number {\n  return a + b;\n}\n";

const MIXED_TEST = [
  'import { describe, expect, it } from "vitest";',
  'import { add } from "../src/math.js";',
  "",
  'describe("add", () => {',
  '  it("adds", () => {',
  "    expect(add(1, 2)).toBe(3);",
  "  });",
  "",
  '  it("is wrong on purpose", () => {',
  "    expect(add(1, 2)).toBe(4);",
  "  });",
  "});",
  "",
].join("\n");

describe("pruneFailingTests", () => {
  it("removes only the failing it() cases and keeps the passing ones", () => {
    const source = [
      'import { expect, it } from "vitest";',
      'it("passes", () => { expect(1).toBe(1); });',
      'it("fails", () => { expect(1).toBe(2); });',
      "",
    ].join("\n");

    const pruned = pruneFailingTests(source, ["fails"]);

    expect(pruned.removed).toEqual(["fails"]);
    expect(pruned.source).toContain('it("passes"');
    expect(pruned.source).not.toContain('it("fails"');
  });
});

describe("workspaceVitestBin", () => {
  it("uses the workspace node_modules/.bin/vitest and falls back to the bundled binary", () => {
    const root = makeRoot({
      "node_modules/.bin/vitest": "#!/usr/bin/env node\n",
    });
    const expected = join(root, "node_modules", ".bin", "vitest");

    expect(workspaceVitestBin(root)).toBe(expected);

    const empty = makeRoot({ "src/math.ts": MATH_MODULE });
    expect(workspaceVitestBin(empty)).toBe(vitestBin());
  });

  it("prefers a nested target package's own vitest binary", () => {
    const root = makeRoot({
      "packages/demo/vitest.config.mjs": "export default {};\n",
      "packages/demo/node_modules/.bin/vitest": "#!/usr/bin/env node\n",
      "node_modules/.bin/vitest": "#!/usr/bin/env node\n",
    });
    const config = join(root, "packages/demo/vitest.config.mjs");

    expect(workspaceVitestBin(root, config)).toBe(
      join(root, "packages/demo/node_modules/.bin/vitest"),
    );
  });
});

describe("installProjectDependencies", () => {
  it("runs npm ci with --engine-strict=false and the env override", () => {
    const workspace = makeRoot({ "package.json": '{"name":"x","version":"1.0.0"}\n' });
    mkdirSync(join(workspace, "node_modules"), { recursive: true });
    const calls: {
      command: string;
      args: readonly string[];
      env: Record<string, string>;
    }[] = [];
    const fakeSpawn: SpawnSyncLike = (command, args, options) => {
      calls.push({ command, args, env: options.env });
      return { status: 0 };
    };

    const outcome = installProjectDependencies(workspace, fakeSpawn);

    expect(outcome).toBe("installed");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("npm");
    expect(calls[0]?.args[0]).toBe("ci");
    expect(calls[0]?.args).toContain("--engine-strict=false");
    expect(calls[0]?.env["npm_config_engine_strict"]).toBe("false");
  });

  it("reports failed when both npm ci and the fallback npm install fail", () => {
    const workspace = makeRoot({ "package.json": '{"name":"x","version":"1.0.0"}\n' });
    const argsSeen: (readonly string[])[] = [];
    const fakeSpawn: SpawnSyncLike = (_command, args) => {
      argsSeen.push(args);
      return { status: 1 };
    };

    expect(installProjectDependencies(workspace, fakeSpawn)).toBe("failed");
    expect(argsSeen).toHaveLength(2);
    expect(argsSeen[0]?.[0]).toBe("ci");
    expect(argsSeen[1]?.[0]).toBe("install");
    for (const args of argsSeen) {
      expect(args).toContain("--engine-strict=false");
    }
  });

  it("says no-package-json without spawning npm when there is no package.json", () => {
    const workspace = makeRoot({ "src/math.ts": MATH_MODULE });
    let spawned = false;
    const fakeSpawn: SpawnSyncLike = () => {
      spawned = true;
      return { status: 0 };
    };

    expect(installProjectDependencies(workspace, fakeSpawn)).toBe(
      "no-package-json",
    );
    expect(spawned).toBe(false);
  });

  it("keeps TestGap's own node_modules intact while installing the workspace", () => {
    const root = makeRoot({ "package.json": '{"name":"x","version":"1.0.0"}\n' });
    const modules = modulesDirectory();
    const before = readdirSync(modules).sort();
    // A fake npm ci that clears the workspace's node_modules the way a real
    // one does; through the old whole-directory symlink this emptied
    // TestGap's own dependencies.
    const fakeNpmCi: SpawnSyncLike = (_command, _args, options) => {
      const nodeModules = join(options.cwd, "node_modules");
      rmSync(nodeModules, { recursive: true, force: true });
      mkdirSync(nodeModules, { recursive: true });
      return { status: 0 };
    };

    const workspace = createWorkspace(root, fakeNpmCi);
    try {
      // TestGap's own install is unchanged and still complete.
      expect(readdirSync(modules).sort()).toEqual(before);
      expect(existsSync(join(modules, "vitest", "package.json"))).toBe(true);
      expect(existsSync(join(modules, "typescript", "package.json"))).toBe(true);
      // The workspace's node_modules is a real directory, and the tool's
      // packages are linked into it individually, after the install.
      expect(
        lstatSync(join(workspace, "node_modules")).isSymbolicLink(),
      ).toBe(false);
      expect(existsSync(join(workspace, "node_modules", "vitest"))).toBe(true);
      expect(
        existsSync(join(workspace, "node_modules", "typescript")),
      ).toBe(true);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("refuses to build a workspace whose dependencies cannot be installed", () => {
    const root = makeRoot({ "package.json": '{"name":"x","version":"1.0.0"}\n' });
    const failingSpawn: SpawnSyncLike = () => ({ status: 1 });

    let failure: unknown;
    try {
      createWorkspace(root, failingSpawn);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(DependencyInstallError);
    expect((failure as Error).message).toBe(
      "dependencies could not be installed",
    );
  });
});

describe("parseReport", () => {
  it("flattens suites into per-test results with relative paths", () => {
    const raw = JSON.stringify({
      testResults: [
        {
          name: "/tmp/work/.testgap/a.testgap.test.ts",
          status: "passed",
          assertionResults: [
            { fullName: "a > works", status: "passed", duration: 2 },
            { fullName: "a > fails", status: "failed", failureMessages: ["boom"] },
            { fullName: "a > skipped", status: "skipped" },
          ],
        },
      ],
    });

    const { results, collectionErrors } = parseReport(raw, "/tmp/work");

    expect(collectionErrors).toEqual([]);
    expect(results).toEqual([
      {
        file: ".testgap/a.testgap.test.ts",
        name: "a > works",
        status: "passed",
        durationMs: 2,
        failureMessages: [],
      },
      {
        file: ".testgap/a.testgap.test.ts",
        name: "a > fails",
        status: "failed",
        durationMs: 0,
        failureMessages: ["boom"],
      },
      {
        file: ".testgap/a.testgap.test.ts",
        name: "a > skipped",
        status: "skipped",
        durationMs: 0,
        failureMessages: [],
      },
    ]);
  });

  it("reports a suite that produced no results as a collection error", () => {
    const raw = JSON.stringify({
      testResults: [
        {
          name: "/tmp/work/.testgap/broken.testgap.test.ts",
          status: "failed",
          message: "Error: boom at collection",
          assertionResults: [],
        },
      ],
    });

    const { results, collectionErrors } = parseReport(raw, "/tmp/work");

    expect(results).toEqual([]);
    expect(collectionErrors).toEqual([
      {
        file: ".testgap/broken.testgap.test.ts",
        message: "Error: boom at collection",
      },
    ]);
  });
});

describe("runTests", () => {
  it(
    "reports per-test pass and fail from a temporary copy",
    () => {
      const root = makeRoot({
        "src/math.ts": MATH_MODULE,
        ".testgap/mixed.testgap.test.ts": MIXED_TEST,
      });

      const report = runTests(root, [".testgap/mixed.testgap.test.ts"], {
        allowUnsandboxed: true,
      });

      expect(report.timedOut).toBe(false);
      expect(report.passed).toBe(1);
      expect(report.failed).toBe(1);
      expect(report.ok).toBe(false);
      expect(report.collectionErrors).toEqual([]);
      expect(
        report.results.map((entry) => [entry.name, entry.status]),
      ).toEqual([
        ["add adds", "passed"],
        ["add is wrong on purpose", "failed"],
      ]);
      expect(report.results.every((entry) =>
        entry.file === ".testgap/mixed.testgap.test.ts",
      )).toBe(true);

      // The analysed tree stays clean: nothing from Vitest lands in it.
      expect(existsSync(join(root, "vitest-report.json"))).toBe(false);
      expect(existsSync(join(root, "node_modules"))).toBe(false);
      expect(existsSync(join(root, ".vitest"))).toBe(false);
    },
    60_000,
  );

  it(
    "stops at the timeout and says so",
    () => {
      const root = makeRoot({
        "src/math.ts": MATH_MODULE,
        ".testgap/mixed.testgap.test.ts": MIXED_TEST,
      });

      const report = runTests(root, [".testgap/mixed.testgap.test.ts"], {
        timeoutMs: 1,
        allowUnsandboxed: true,
      });

      expect(report.timedOut).toBe(true);
      expect(report.results).toEqual([]);
      expect(report.ok).toBe(false);
    },
    60_000,
  );

  it(
    "reports a file that throws at collection even when another file passes",
    () => {
      const root = makeRoot({
        "src/math.ts": MATH_MODULE,
        ".testgap/healthy.testgap.test.ts": [
          'import { expect, it } from "vitest";',
          'it("passes", () => {',
          "  expect(1).toBe(1);",
          "});",
          "",
        ].join("\n"),
        ".testgap/broken.testgap.test.ts":
          'throw new Error("boom at collection");\n',
      });

      const report = runTests(
        root,
        [
          ".testgap/healthy.testgap.test.ts",
          ".testgap/broken.testgap.test.ts",
        ],
        { allowUnsandboxed: true },
      );

      expect(report.passed).toBe(1);
      expect(report.collectionErrors).toHaveLength(1);
      expect(report.collectionErrors[0]?.file).toBe(
        ".testgap/broken.testgap.test.ts",
      );
      expect(report.ok).toBe(false);
      expect(report.exitCode).not.toBe(0);
    },
    60_000,
  );
});

describe("per-test baseline pruning", () => {
  it(
    "prunes failing it() cases and sends the passing remainder to the mutation check",
    () => {
      const source =
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const root = makeRoot({
        "src/math.ts": source,
        ".testgap/add.testgap.test.ts": [
          'import { expect, it } from "vitest";',
          'import { add } from "../src/math.js";',
          'it("adds", () => { expect(add(1, 2)).toBe(3); });',
          'it("fails on head", () => { expect(add(1, 2)).toBe(4); });',
          "",
        ].join("\n"),
      });
      const [func] = extractFunctions("src/math.ts", source);
      const workspace = createWorkspace(root);
      try {
        const outcomes = verifyInWorkspace(
          workspace,
          [{ func: func as ChangedFunction, testFile: ".testgap/add.testgap.test.ts" }],
          { allowUnsandboxed: true },
        );
        const outcome = outcomes[0];
        expect(outcome?.baselinePassed).toBe(true);
        expect(outcome?.pruned).toEqual(["fails on head"]);
        expect(outcome?.verified).toBe(true);
        const remaining = readFileSync(
          join(workspace, ".testgap/add.testgap.test.ts"),
          "utf8",
        );
        expect(remaining).toContain('it("adds"');
        expect(remaining).not.toContain("fails on head");
      } finally {
        removeWorkspace(workspace);
      }
    },
    60_000,
  );
});

describe("target package vitest config", () => {
  const NESTED_TEST = [
    'import { expect, it } from "vitest";',
    'import { add } from "../src/math.js";',
    "",
    'it("adds", () => {',
    "  expect(add(1, 2)).toBe(3);",
    "});",
    "",
  ].join("\n");

  it(
    "loads a nested package's config that imports its own package from the workspace root node_modules",
    () => {
      const root = makeRoot({
        "packages/demo/package.json": JSON.stringify({
          name: "@scope/demo",
          type: "module",
          exports: { "./vitest-preset": "./vitest-preset.mjs" },
        }),
        "packages/demo/vitest-preset.mjs":
          'export default { test: { environment: "node" } };\n',
        "packages/demo/vitest.config.mjs": [
          'import { defineConfig, mergeConfig } from "vitest/config";',
          'import preset from "@scope/demo/vitest-preset";',
          "export default mergeConfig(preset, defineConfig({}));",
          "",
        ].join("\n"),
        "packages/demo/src/math.ts": MATH_MODULE,
        "packages/demo/.testgap/add.testgap.test.ts": NESTED_TEST,
      });

      const report = runTests(
        root,
        ["packages/demo/.testgap/add.testgap.test.ts"],
        { allowUnsandboxed: true },
      );

      expect(report.runnerConfigError).toBeNull();
      expect(report.passed).toBe(1);
      expect(report.failed).toBe(0);
      expect(report.ok).toBe(true);
    },
    60_000,
  );

  it(
    "collects generated tests under a projects-style target vitest config",
    () => {
      const root = makeRoot({
        "vitest.config.mjs": [
          'import { defineConfig } from "vitest/config";',
          "export default defineConfig({",
          "  test: {",
          "    projects: [",
          '      { test: { name: "unit", include: ["src/**/*.test.ts"], environment: "node" } },',
          "    ],",
          "  },",
          "});",
          "",
        ].join("\n"),
        "src/math.ts": MATH_MODULE,
        ".testgap/add.testgap.test.ts": NESTED_TEST,
      });

      const report = runTests(
        root,
        [".testgap/add.testgap.test.ts"],
        { allowUnsandboxed: true },
      );

      expect(report.runnerConfigError).toBeNull();
      expect(report.passed).toBe(1);
      expect(report.failed).toBe(0);
      expect(report.ok).toBe(true);
    },
    60_000,
  );

  it(
    "records runner_config_error instead of a head test failure when the target config cannot load",
    async () => {
      const { extractFunctions } = await import("../src/functions.js");
      const { verifyGeneratedTests } = await import("../src/runner.js");
      const root = makeRoot({
        "packages/demo/package.json": JSON.stringify({
          name: "@scope/demo",
          type: "module",
        }),
        "packages/demo/vitest.config.mjs":
          'import missing from "@scope/demo/does-not-exist";\nexport default missing;\n',
        "packages/demo/src/math.ts": MATH_MODULE,
        "packages/demo/.testgap/add.testgap.test.ts": NESTED_TEST,
      });

      const report = runTests(
        root,
        ["packages/demo/.testgap/add.testgap.test.ts"],
        { allowUnsandboxed: true },
      );

      expect(report.runnerConfigError).toContain("runner_config_error");
      expect(report.passed).toBe(0);
      expect(report.failed).toBe(0);
      expect(report.collectionErrors).toEqual([]);
      expect(report.ok).toBe(false);

      const [func] = extractFunctions("packages/demo/src/math.ts", MATH_MODULE);
      const outcomes = verifyGeneratedTests(
        root,
        [
          {
            func: func as Parameters<typeof verifyGeneratedTests>[1][number]["func"],
            testFile: "packages/demo/.testgap/add.testgap.test.ts",
          },
        ],
        { allowUnsandboxed: true },
      );
      expect(outcomes[0]?.runnerConfigError).toContain("runner_config_error");
      expect(outcomes[0]?.baselinePassed).toBe(false);
      expect(outcomes[0]?.errors).toEqual([]);
    },
    60_000,
  );
});
