import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parseUnifiedDiff } from "../src/diff.js";
import { changedFunctions } from "../src/functions.js";
import { analyzeUsage, findTestFiles } from "../src/untested.js";

const fixtureRoot = fileURLToPath(new URL("../fixtures/basic/head", import.meta.url));
const fixtureDiff = readFileSync(
  new URL("../fixtures/basic/pr.diff", import.meta.url),
  "utf8",
);

const temporaryRoots: string[] = [];

function makeProject(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "testgap-"));
  temporaryRoots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

describe("analyzeUsage on the basic fixture PR", () => {
  it("counts a function tested only when a test imports and calls it", () => {
    const functions = changedFunctions(fixtureRoot, parseUnifiedDiff(fixtureDiff));
    const usage = analyzeUsage(fixtureRoot, functions);

    expect(
      usage.map((entry) => ({
        name: entry.function.name,
        tested: entry.tested,
        testFiles: entry.testFiles,
      })),
    ).toEqual([
      { name: "parseCoupon", tested: false, testFiles: [] },
      { name: "applyDiscount", tested: false, testFiles: [] },
      { name: "clamp", tested: true, testFiles: ["src/util.test.ts"] },
    ]);
  });
});

describe("analyzeUsage details", () => {
  const func = (name: string) => ({
    id: `src/math.ts#${name}`,
    file: "src/math.ts",
    name,
    kind: "function" as const,
    className: null,
    startLine: 1,
    endLine: 3,
  });

  it("accepts a renamed import that is called", () => {
    const root = makeProject({
      "src/math.ts": "export function add(a: number, b: number): number { return a + b; }\n",
      "src/math.test.ts":
        'import { add as sum } from "./math.js";\nsum(1, 2);\n',
    });

    const [usage] = analyzeUsage(root, [func("add")]);

    expect(usage?.tested).toBe(true);
    expect(usage?.testFiles).toEqual(["src/math.test.ts"]);
  });

  it("accepts a namespace import that is called", () => {
    const root = makeProject({
      "src/math.ts": "export function add(a: number, b: number): number { return a + b; }\n",
      "src/math.test.ts": 'import * as math from "./math.js";\nmath.add(1, 2);\n',
    });

    const [usage] = analyzeUsage(root, [func("add")]);

    expect(usage?.tested).toBe(true);
  });

  it("does not count an import that is never called", () => {
    const root = makeProject({
      "src/math.ts": "export function add(a: number, b: number): number { return a + b; }\n",
      "src/math.test.ts": 'import { add } from "./math.js";\nconst later = add;\n',
    });

    const [usage] = analyzeUsage(root, [func("add")]);

    expect(usage?.tested).toBe(false);
  });
});

describe("findTestFiles walk", () => {
  it("skips node_modules, .git and symlinked directories without looping", () => {
    const root = mkdtempSync(join(tmpdir(), "testgap-walk-"));
    temporaryRoots.push(root);
    const outside = mkdtempSync(join(tmpdir(), "testgap-walk-outside-"));
    temporaryRoots.push(outside);

    const write = (path: string, content: string): void => {
      const full = join(root, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    };
    write("src/real.test.ts", 'it("real", () => {});\n');
    write("src/helper.ts", "export const helper = 1;\n");
    // A nested package with its own node_modules.
    write(
      "packages/inner/node_modules/pkg/index.test.ts",
      'it("inside node_modules", () => {});\n',
    );
    // A test file under .git.
    write(".git/hooks/hook.test.ts", 'it("inside .git", () => {});\n');
    // A test file reachable only through a symlinked directory.
    writeFileSync(
      join(outside, "linked.test.ts"),
      'it("through a symlink", () => {});\n',
    );
    // node_modules/self pointing back at the repo root: a symlink loop.
    mkdirSync(join(root, "node_modules"), { recursive: true });
    symlinkSync(root, join(root, "node_modules", "self"), "dir");
    // A symlinked source directory pointing at a parent (the repo root).
    mkdirSync(join(root, "src"), { recursive: true });
    symlinkSync(root, join(root, "src", "parent-link"), "dir");
    symlinkSync(outside, join(root, "src", "linked-dir"), "dir");

    const started = Date.now();
    const found = findTestFiles(root);
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(2_000);
    expect(found).toEqual(["src/real.test.ts"]);
    for (const path of found) {
      expect(path).not.toContain("node_modules");
      expect(path).not.toContain(".git");
      expect(path).not.toContain("linked");
    }
  });
});
