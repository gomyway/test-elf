import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractFunctions, type ChangedFunction } from "../src/functions.js";
import {
  MAX_MUTANTS_PER_FUNCTION,
  mutateFunction,
} from "../src/mutate.js";
import { verifyGeneratedTests } from "../src/runner.js";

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
  const root = mkdtempSync(join(tmpdir(), "testgap-mutate-"));
  temporaryRoots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function only(functions: readonly ChangedFunction[], name: string): ChangedFunction {
  const found = functions.find((func) => func.name === name);
  if (found === undefined) {
    throw new Error(`missing function ${name}`);
  }
  return found;
}

const SAMPLE_SOURCE = [
  "export function clamp(value: number, min: number, max: number): number {",
  "  if (min > max) {",
  "    return min;",
  "  }",
  "  return Math.min(Math.max(value, min), max);",
  "}",
  "",
  "export function untouched(a: number): number {",
  "  return a + 1;",
  "}",
  "",
].join("\n");

const SAMPLE_FUNCTIONS = extractFunctions("src/util.ts", SAMPLE_SOURCE);

describe("mutateFunction", () => {
  it("mutates only inside the target function", () => {
    const clamp = only(SAMPLE_FUNCTIONS, "clamp");
    const untouchedText =
      "export function untouched(a: number): number {\n  return a + 1;\n}";

    const mutants = mutateFunction(SAMPLE_SOURCE, clamp);

    expect(mutants.length).toBeGreaterThan(0);
    for (const mutant of mutants) {
      expect(mutant.mutatedSource).toContain(untouchedText);
      expect(mutant.functionId).toBe("src/util.ts#clamp");
      expect(mutant.mutatedSource).not.toBe(SAMPLE_SOURCE);
    }
  });

  it("applies one single-token edit per mutant", () => {
    const clamp = only(SAMPLE_FUNCTIONS, "clamp");

    for (const mutant of mutateFunction(SAMPLE_SOURCE, clamp)) {
      const before = SAMPLE_SOURCE.split("\n");
      const after = mutant.mutatedSource.split("\n");
      const differing = before.filter((line, index) => line !== after[index]);
      expect(differing).toHaveLength(1);
    }
  });

  it("covers comparisons, arithmetic, numbers and returns", () => {
    const source = [
      "export function scale(value: number, factor: number): number {",
      "  if (value > 0 && factor !== 1) {",
      "    return value - factor;",
      "  }",
      "  return 0;",
      "}",
      "",
    ].join("\n");
    const [func] = extractFunctions("src/scale.ts", source);

    const descriptions = mutateFunction(source, func as ChangedFunction).map(
      (mutant) => mutant.description,
    );

    expect(descriptions.some((text) => text.startsWith("flip >"))).toBe(true);
    expect(descriptions.some((text) => text.startsWith("flip !=="))).toBe(true);
    expect(descriptions.some((text) => text.startsWith("flip -"))).toBe(true);
    expect(descriptions.some((text) => text.startsWith("change "))).toBe(true);
    expect(
      descriptions.some((text) => text === "return undefined instead of the expression"),
    ).toBe(true);
  });

  it("flips booleans and equality operators", () => {
    const source = [
      "export function pick(a: number, b: number): number {",
      "  if (a === b) {",
      "    return a;",
      "  }",
      "  return b;",
      "}",
      "",
      "export function flag(): boolean {",
      "  return true;",
      "}",
      "",
    ].join("\n");
    const functions = extractFunctions("src/pick.ts", source);
    const pick = only(functions, "pick");
    const flag = only(functions, "flag");

    const pickDescriptions = mutateFunction(source, pick).map(
      (mutant) => mutant.description,
    );
    expect(pickDescriptions).toContain("flip === to !==");

    const flagMutants = mutateFunction(source, flag);
    expect(flagMutants.map((mutant) => mutant.description)).toContain(
      "flip true to false",
    );
    const booleanMutant = flagMutants.find(
      (mutant) => mutant.description === "flip true to false",
    );
    expect(booleanMutant?.mutatedSource).toContain("return false;");
  });

  it("caps the number of mutants per function", () => {
    const source = [
      "export function many(a: number): number {",
      "  const one = 1;",
      "  const two = 2;",
      "  const three = 3;",
      "  const four = 4;",
      "  const five = 5;",
      "  const six = 6;",
      "  const seven = 7;",
      "  return a + one + two + three + four + five + six + seven;",
      "}",
      "",
    ].join("\n");
    const [func] = extractFunctions("src/many.ts", source);

    const mutants = mutateFunction(source, func as ChangedFunction);

    expect(mutants).toHaveLength(MAX_MUTANTS_PER_FUNCTION);
    expect(mutants.map((mutant) => mutant.id)).toEqual([
      "src/many.ts#many#m1",
      "src/many.ts#many#m2",
      "src/many.ts#many#m3",
      "src/many.ts#many#m4",
      "src/many.ts#many#m5",
      "src/many.ts#many#m6",
    ]);
  });

  it("mutates assertion functions declared asserts x is T", () => {
    const source = [
      "export function assertArray(value: unknown, message?: string): asserts value is unknown[] {",
      "  if (!Array.isArray(value)) {",
      "    throw new TypeError(message ?? \"Expected an array\");",
      "  }",
      "}",
      "",
    ].join("\n");
    const [func] = extractFunctions("src/assert.ts", source);

    const mutants = mutateFunction(source, func as ChangedFunction);
    const descriptions = mutants.map((mutant) => mutant.description);

    expect(descriptions).toContain(
      "drop the assertion throw condition (never throws)",
    );
    expect(descriptions).toContain("negate the assertion throw condition");
    expect(descriptions).toContain("return early without asserting");
    expect(
      mutants.find((mutant) => mutant.description.startsWith("drop the assertion"))
        ?.mutatedSource,
    ).toContain("if (false) {");
    expect(
      mutants.find((mutant) => mutant.description.startsWith("negate the assertion"))
        ?.mutatedSource,
    ).toContain("if (!(!Array.isArray(value))) {");
    expect(
      mutants.find((mutant) => mutant.description === "return early without asserting")
        ?.mutatedSource,
    ).toContain("{ return;");
  });

  it("falls back to a body-level mutant when no other site applies", () => {
    const source = [
      "export function noop(value: unknown): void {",
      "  void value;",
      "}",
      "",
    ].join("\n");
    const [func] = extractFunctions("src/plain.ts", source);

    const mutants = mutateFunction(source, func as ChangedFunction);

    expect(mutants).toHaveLength(1);
    expect(mutants[0]?.description).toBe("empty the function body");
    expect(mutants[0]?.mutatedSource).toContain("): void {}");
  });

  it("returns no mutants when the function cannot be located", () => {
    const func: ChangedFunction = {
      id: "src/util.ts#missing",
      file: "src/util.ts",
      name: "missing",
      kind: "function",
      className: null,
      startLine: 1,
      endLine: 2,
    };

    expect(mutateFunction(SAMPLE_SOURCE, func)).toEqual([]);
  });
});

describe("mutation verification", () => {
  it(
    "drops a vacuous toBeDefined test and keeps a real assertion",
    () => {
      const moduleSource =
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const root = makeRoot({
        "src/math.ts": moduleSource,
        ".testgap/vacuous.testgap.test.ts": [
          'import { expect, it } from "vitest";',
          'import { add } from "../src/math.js";',
          "",
          'it("is defined", () => {',
          "  expect(add).toBeDefined();",
          "});",
          "",
        ].join("\n"),
        ".testgap/real.testgap.test.ts": [
          'import { expect, it } from "vitest";',
          'import { add } from "../src/math.js";',
          "",
          'it("adds", () => {',
          "  expect(add(1, 2)).toBe(3);",
          "});",
          "",
        ].join("\n"),
      });
      const [func] = extractFunctions("src/math.ts", moduleSource);

      const outcomes = verifyGeneratedTests(
        root,
        [
          { func: func as ChangedFunction, testFile: ".testgap/vacuous.testgap.test.ts" },
          { func: func as ChangedFunction, testFile: ".testgap/real.testgap.test.ts" },
        ],
        { allowUnsandboxed: true },
      );

      const vacuous = outcomes.find(
        (outcome) => outcome.testFile === ".testgap/vacuous.testgap.test.ts",
      );
      const real = outcomes.find(
        (outcome) => outcome.testFile === ".testgap/real.testgap.test.ts",
      );

      expect(vacuous?.mutants.length).toBeGreaterThan(0);
      expect(vacuous?.verified).toBe(false);
      expect(vacuous?.survived).toEqual(vacuous?.mutants.map((m) => m.id));
      expect(real?.verified).toBe(true);
      expect(real?.killed.length).toBeGreaterThan(0);
    },
    120_000,
  );

  it(
    "never verifies a test that fails on the unchanged head",
    () => {
      const moduleSource =
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const root = makeRoot({
        "src/math.ts": moduleSource,
        ".testgap/wrong.testgap.test.ts": [
          'import { expect, it } from "vitest";',
          'import { add } from "../src/math.js";',
          "",
          'it("expects the wrong value", () => {',
          "  expect(add(1, 2)).toBe(99);",
          "});",
          "",
        ].join("\n"),
      });
      const [func] = extractFunctions("src/math.ts", moduleSource);

      const [outcome] = verifyGeneratedTests(
        root,
        [
          {
            func: func as ChangedFunction,
            testFile: ".testgap/wrong.testgap.test.ts",
          },
        ],
        { allowUnsandboxed: true },
      );

      expect(outcome?.baselinePassed).toBe(false);
      expect(outcome?.verified).toBe(false);
      expect(outcome?.killed).toEqual([]);
      expect(outcome?.mutants).toEqual([]);
    },
    120_000,
  );
});
