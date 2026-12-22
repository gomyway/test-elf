import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff.js";
import {
  changedFunctions,
  exportedCallerOf,
  extractFunctions,
  intersectsRanges,
  isTestSupportFile,
  type ChangedFunction,
} from "../src/functions.js";

const fixtureRoot = fileURLToPath(new URL("../fixtures/basic/head", import.meta.url));
const fixtureDiff = readFileSync(
  new URL("../fixtures/basic/pr.diff", import.meta.url),
  "utf8",
);

describe("changedFunctions on the basic fixture PR", () => {
  it("maps the changed ranges to the exported functions they touch", () => {
    const functions = changedFunctions(fixtureRoot, parseUnifiedDiff(fixtureDiff));

    expect(functions.map((func) => func.id)).toEqual([
      "src/coupon.ts#parseCoupon",
      "src/price.ts#applyDiscount",
      "src/util.ts#clamp",
    ]);
    expect(functions.map((func) => func.kind)).toEqual([
      "function",
      "function",
      "function",
    ]);
  });

  it("ignores the added test file", () => {
    const functions = changedFunctions(fixtureRoot, parseUnifiedDiff(fixtureDiff));

    expect(functions.some((func) => func.file.endsWith(".test.ts"))).toBe(false);
  });
});

describe("test and test-support files are never mapped as source", () => {
  const files: Record<string, string> = {
    "src/plain.ts":
      "export function plain(a: number): number {\n  return a + 1;\n}\n",
    "helper.test-prop.ts":
      "export function propertyHelper(a: number): number {\n  return a;\n}\n",
    "src/foo.spec.tsx":
      "export function specHelper(a: number): number {\n  return a;\n}\n",
    "src/index.test-d.ts":
      "export function typeHelper(a: number): number {\n  return a;\n}\n",
    "__tests__/util.ts":
      "export function testFolderHelper(a: number): number {\n  return a;\n}\n",
    "test/fixture.ts":
      "export function testDirHelper(a: number): number {\n  return a;\n}\n",
    "tests/setup.ts":
      "export function testsDirHelper(a: number): number {\n  return a;\n}\n",
    "vitest.config.ts":
      "export function vitestSetup(a: number): number {\n  return a;\n}\n",
    "jest.setup.ts":
      "export function jestSetup(a: number): number {\n  return a;\n}\n",
  };

  it("flags test and test-support paths, not plain source", () => {
    expect(isTestSupportFile("helper.test-prop.ts")).toBe(true);
    expect(isTestSupportFile("src/foo.test.ts")).toBe(true);
    expect(isTestSupportFile("src/foo.spec.tsx")).toBe(true);
    expect(isTestSupportFile("src/index.test-d.ts")).toBe(true);
    expect(isTestSupportFile("__tests__/util.ts")).toBe(true);
    expect(isTestSupportFile("test/fixture.ts")).toBe(true);
    expect(isTestSupportFile("tests/setup.ts")).toBe(true);
    expect(isTestSupportFile("vitest.config.ts")).toBe(true);
    expect(isTestSupportFile("jest.setup.ts")).toBe(true);
    expect(isTestSupportFile("src/plain.ts")).toBe(false);
    expect(isTestSupportFile("src/attest.ts")).toBe(false);
  });

  it("maps only the real source file out of a diff touching test helpers", () => {
    const root = mkdtempSync(join(tmpdir(), "testgap-map-"));
    try {
      const chunks: string[] = [];
      for (const [path, content] of Object.entries(files)) {
        const full = join(root, path);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, content);
        const lines = content.trimEnd().split("\n");
        chunks.push(
          `diff --git a/${path} b/${path}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${path}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((line) => `+${line}`),
          "",
        );
      }
      const functions = changedFunctions(
        root,
        parseUnifiedDiff(chunks.join("\n")),
      );

      expect(functions.map((func) => func.id)).toEqual(["src/plain.ts#plain"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("extractFunctions", () => {
  it("finds exported function declarations, arrow consts and class methods", () => {
    const source = [
      "export function plain(a: number): number {",
      "  return a;",
      "}",
      "",
      "export const arrow = (a: number): number => a + 1;",
      "",
      "export class Counter {",
      "  increment(by: number): number {",
      "    return by;",
      "  }",
      "}",
      "",
      "function hidden(): void {}",
      "",
      "const notExported = () => 1;",
      "",
    ].join("\n");

    const functions = extractFunctions("src/sample.ts", source);

    expect(functions.map((func) => func.id)).toEqual([
      "src/sample.ts#plain",
      "src/sample.ts#arrow",
      "src/sample.ts#Counter.increment",
      "src/sample.ts#notExported",
    ]);
    expect(functions.map((func) => func.kind)).toEqual([
      "function",
      "arrow",
      "method",
      "arrow",
    ]);
  });

  it("maps generic, async and unexported arrow consts", () => {
    const source = [
      "export const exportedGeneric = <T>(...sources: Array<Partial<T> | undefined>): T => {",
      "  return sources[0] as T;",
      "};",
      "",
      "const deepMergeInternal = <T>(isRoot: boolean, ...sources: Array<Partial<T> | undefined>): T => {",
      "  return sources[0] as T;",
      "};",
      "",
      "const load = async (id: string): Promise<string> => {",
      "  return id;",
      "};",
      "",
      "function hidden(): void {}",
      "",
    ].join("\n");

    const functions = extractFunctions("src/merge.ts", source);

    expect(functions.map((func) => func.id)).toEqual([
      "src/merge.ts#exportedGeneric",
      "src/merge.ts#deepMergeInternal",
      "src/merge.ts#load",
    ]);
    expect(functions.every((func) => func.kind === "arrow")).toBe(true);
  });

  it("marks which mapped functions are exported", () => {
    const source = [
      "export function pub(a: number): number {",
      "  return a;",
      "}",
      "",
      "export const exportedArrow = (a: number): number => a + 1;",
      "",
      "const privateArrow = (a: number): number => a - 1;",
      "",
      "export class Box {",
      "  size(): number {",
      "    return 1;",
      "  }",
      "}",
      "",
    ].join("\n");
    const functions = extractFunctions("src/flags.ts", source);
    const exported = new Map(
      functions.map((func) => [func.name, func.exported ?? null]),
    );

    expect(exported.get("pub")).toBe(true);
    expect(exported.get("exportedArrow")).toBe(true);
    expect(exported.get("privateArrow")).toBe(false);
    expect(exported.get("size")).toBe(true);
  });

  it("finds the exported caller of a module-private function", () => {
    const source = [
      "export function pub(a: number, b: number): number {",
      "  return helper(a, b);",
      "}",
      "",
      "const helper = (a: number, b: number): number => a + b;",
      "",
      "const orphan = (a: number): number => a - 1;",
      "",
      "export const exportedArrow = (a: number): number => helper(a, 1);",
      "",
    ].join("\n");
    const functions = extractFunctions("src/route.ts", source);
    const helper = functions.find((func) => func.name === "helper");
    const orphan = functions.find((func) => func.name === "orphan");
    expect(helper?.exported).toBe(false);
    expect(orphan?.exported).toBe(false);

    // The first exported caller in source order wins.
    expect(exportedCallerOf(source, helper as ChangedFunction)?.id).toBe(
      "src/route.ts#pub",
    );
    // No exported function calls the orphan.
    expect(exportedCallerOf(source, orphan as ChangedFunction)).toBeNull();
    // An exported function has no caller to route through.
    const pub = functions.find((func) => func.name === "pub");
    expect(exportedCallerOf(source, pub as ChangedFunction)).toBeNull();
  });

  it("does not report non-exported function declarations", () => {
    const source = "function hidden(): void {}\n";

    expect(extractFunctions("src/sample.ts", source)).toEqual([]);
  });
});

describe("intersectsRanges", () => {
  const func = {
    id: "src/sample.ts#f",
    file: "src/sample.ts",
    name: "f",
    kind: "function" as const,
    className: null,
    startLine: 5,
    endLine: 10,
  };

  it("detects overlap and separation", () => {
    expect(intersectsRanges(func, [{ start: 10, end: 12 }])).toBe(true);
    expect(intersectsRanges(func, [{ start: 1, end: 4 }])).toBe(false);
    expect(intersectsRanges(func, [])).toBe(false);
  });
});
