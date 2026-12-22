import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractFunctions, type ChangedFunction } from "../src/functions.js";
import {
  buildPrompt,
  collectImportedTypes,
  generateTests,
  generatedTestPath,
  importSpecifierFor,
  resolveTestPaths,
  stripFences,
  typeCheck,
} from "../src/generate.js";
import * as ts from "typescript";
import { LlmError } from "../src/llm.js";
import type { ChatOptions, LlmResult } from "../src/llm.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const fixtureRoot = fileURLToPath(new URL("../fixtures/basic/head", import.meta.url));

const temporaryRoots: string[] = [];

afterEach(() => {
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  }
  rmSync(join(fixtureRoot, ".testgap"), { recursive: true, force: true });
  rmSync(join(repoRoot, ".testgap"), { recursive: true, force: true });
});

/** Creates a throwaway project inside the repository so vitest types resolve. */
function makeRoot(files: Record<string, string>): string {
  mkdirSync(join(repoRoot, ".testgap"), { recursive: true });
  const root = mkdtempSync(join(repoRoot, ".testgap", "tmp-"));
  temporaryRoots.push(root);
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function validTestFor(name: string, specifier: string): string {
  return [
    'import { describe, expect, it } from "vitest";',
    `import { ${name} } from "${specifier}";`,
    "",
    `describe("${name}", () => {`,
    '  it("is callable", () => {',
    `    expect(typeof ${name}).toBe("function");`,
    "  });",
    "});",
    "",
  ].join("\n");
}

function mockChat(
  build: (callIndex: number, prompt: string) => string,
  finishReason: string | null = "stop",
): (options: ChatOptions) => Promise<LlmResult> {
  let calls = 0;
  return async (options: ChatOptions) => {
    const prompt =
      options.messages[options.messages.length - 1]?.content ?? "";
    calls += 1;
    return {
      text: build(calls, prompt),
      model: "mock-model",
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      ms: 0,
      finishReason,
    };
  };
}

function describeFunction(prompt: string): { name: string; specifier: string } {
  const name = /Function under test: `([^`]+)`/.exec(prompt)?.[1] ?? "";
  const specifier = /Import the function from "([^"]+)"/.exec(prompt)?.[1] ?? "";
  return { name, specifier };
}

describe("stripFences", () => {
  it("unwraps a fenced TypeScript answer", () => {
    const fenced = '```ts\nimport { it } from "vitest";\nit("x", () => {});\n```';

    expect(stripFences(fenced)).toBe(
      'import { it } from "vitest";\nit("x", () => {});',
    );
  });

  it("leaves raw content untouched", () => {
    expect(stripFences("const x = 1;\n")).toBe("const x = 1;");
  });
});

describe("generatedTestPath", () => {
  const make = (id: string, name: string): ChangedFunction => ({
    id,
    file: `${id.split("#")[0] ?? ""}`,
    name,
    kind: "function",
    className: null,
    startLine: 1,
    endLine: 3,
  });

  it("uses the function name when it is unique", () => {
    const func = make("src/price.ts#applyDiscount", "applyDiscount");

    expect(generatedTestPath(func)).toBe(
      ".testgap/applyDiscount.testgap.test.ts",
    );
  });

  it("gives same-named functions in different modules distinct files", () => {
    const alpha = make("src/alpha.ts#calculate", "calculate");
    const beta = make("src/beta.ts#calculate", "calculate");

    const paths = resolveTestPaths([alpha, beta]);

    expect(paths.get(alpha.id)).not.toBe(paths.get(beta.id));
    expect(paths.size).toBe(2);
    for (const path of paths.values()) {
      expect(path.endsWith(".testgap.test.ts")).toBe(true);
    }
  });
});

describe("importSpecifierFor", () => {
  it("points from .testgap back at the module", () => {
    const func: ChangedFunction = {
      id: "src/price.ts#applyDiscount",
      file: "src/price.ts",
      name: "applyDiscount",
      kind: "function",
      className: null,
      startLine: 14,
      endLine: 20,
    };

    expect(
      importSpecifierFor(func, ".testgap/applyDiscount.testgap.test.ts"),
    ).toBe("../src/price.js");
  });
});

describe("buildPrompt", () => {
  it("includes the module source, the function span and the import rule", () => {
    const func: ChangedFunction = {
      id: "src/price.ts#applyDiscount",
      file: "src/price.ts",
      name: "applyDiscount",
      kind: "function",
      className: null,
      startLine: 14,
      endLine: 20,
    };
    const source = [
      "export function applyDiscount(total: number, percent: number): number {",
      "  return total;",
      "}",
      "",
    ].join("\n");

    const messages = buildPrompt(
      func,
      source,
      "../src/price.js",
      ".testgap/applyDiscount.testgap.test.ts",
      'import { it } from "vitest";',
    );
    const prompt = messages[1]?.content ?? "";

    expect(prompt).toContain(source);
    expect(prompt).toContain("applyDiscount");
    expect(prompt).toContain('Import the function from "../src/price.js"');
    expect(prompt).toContain("Never mock the function under test");
    expect(prompt).toContain("Style sample");
  });

  it("includes the imported type declarations when given", () => {
    const func: ChangedFunction = {
      id: "src/merge.ts#deepMerge",
      file: "src/merge.ts",
      name: "deepMerge",
      kind: "function",
      className: null,
      startLine: 1,
      endLine: 3,
    };
    const messages = buildPrompt(
      func,
      "export function deepMerge(input: Input): void { void input; }\n",
      "../src/merge.js",
      ".testgap/deepMerge.testgap.test.ts",
      null,
      "export interface Input { retry?: number | object; }",
    );
    const prompt = messages[1]?.content ?? "";

    expect(prompt).toContain("Imported type declarations");
    expect(prompt).toContain("export interface Input");
    expect(prompt).toContain("retry?: number | object;");
  });
});

describe("typeCheck rootDir coverage", () => {
  it("type-checks a generated test outside the project's rootDir (TS6059)", () => {
    const root = makeRoot({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          rootDir: "src",
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src"],
      }),
      "src/math.ts":
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      ".testgap/clean.testgap.test.ts": [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n"),
    });

    // Reproduction: compiling the test with the project's own rootDir (src)
    // reports TS6059, because the generated test lives outside it.
    const config = JSON.parse(
      readFileSync(join(root, "tsconfig.json"), "utf8"),
    ) as Record<string, unknown>;
    const parsed = ts.parseJsonConfigFileContent(
      config,
      ts.sys,
      root,
    );
    const oldProgram = ts.createProgram({
      rootNames: [join(root, ".testgap/clean.testgap.test.ts")],
      options: { ...parsed.options, noEmit: true, skipLibCheck: true },
    });
    const oldCodes = ts
      .getPreEmitDiagnostics(oldProgram)
      .map((diagnostic) => diagnostic.code);
    expect(oldCodes).toContain(6059);

    // The gate now compiles the test through a generated tsconfig that
    // extends the project's config and covers the generated test path.
    const errors = typeCheck(root, ".testgap/clean.testgap.test.ts");
    expect(errors.join("\n")).not.toContain("TS6059");
    expect(errors).toEqual([]);
  });
});

describe("typeCheck baseline gate", () => {
  it("ignores pre-existing project errors but reports the test's own", () => {
    const root = makeRoot({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src"],
      }),
      "src/bad.ts": 'export const broken: number = "not a number";\n',
      "src/math.ts":
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      ".testgap/clean.testgap.test.ts": [
        'import { expect, it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        'it("adds", () => {',
        "  expect(add(1, 2)).toBe(3);",
        "});",
        "",
      ].join("\n"),
      ".testgap/broken.testgap.test.ts": [
        'import { it } from "vitest";',
        'import { add } from "../src/math.js";',
        "",
        "const wrong: string = add(1, 2);",
        "void wrong;",
        "",
      ].join("\n"),
    });

    // The project's own pre-existing error does not reject a clean test.
    expect(typeCheck(root, ".testgap/clean.testgap.test.ts")).toEqual([]);
    // A diagnostic in the generated test file itself still fails the gate.
    const errors = typeCheck(root, ".testgap/broken.testgap.test.ts");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toContain("broken.testgap.test.ts");
    expect(errors.join("\n")).toContain("TS2322");
  });

  it("counts only diagnostics in the generated test file and ignores repo source errors", () => {
    const root = makeRoot({
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          strict: true,
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src"],
      }),
      "src/legacy.ts": [
        "export function loose(input) {",
        "  return input;",
        "}",
        "export function bad(o: { a: number }): number {",
        "  return o.nope;",
        "}",
        "",
      ].join("\n"),
      ".testgap/clean.testgap.test.ts": [
        'import { expect, it } from "vitest";',
        'import { loose, bad } from "../src/legacy.js";',
        "",
        'it("uses the legacy module", () => {',
        '  expect(typeof loose).toBe("function");',
        "  expect(bad({ a: 1 })).toBe(1);",
        "});",
        "",
      ].join("\n"),
      ".testgap/broken.testgap.test.ts": [
        'import { expect, it } from "vitest";',
        'import { bad } from "../src/legacy.js";',
        "",
        'it("assigns the wrong type", () => {',
        "  const wrong: string = bad({ a: 1 });",
        "  expect(wrong).toBe('1');",
        "});",
        "",
      ].join("\n"),
    });

    // TS7006 and TS2339 live in src/legacy.ts, not in the generated test.
    expect(typeCheck(root, ".testgap/clean.testgap.test.ts")).toEqual([]);
    // A diagnostic in the generated test file itself is counted and fails.
    const errors = typeCheck(root, ".testgap/broken.testgap.test.ts");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toContain("broken.testgap.test.ts");
    expect(errors.join("\n")).toContain("TS2322");
    expect(errors.join("\n")).not.toContain("legacy.ts");
    expect(errors.join("\n")).not.toContain("TS7006");
    expect(errors.join("\n")).not.toContain("TS2339");
  });
});

describe("collectImportedTypes", () => {
  it("resolves the type and interface declarations the module imports", () => {
    const root = makeRoot({
      "src/types.ts": [
        "export interface Input {",
        "  retry?: number | object;",
        "}",
        "",
        "export type Header = Record<string, string>;",
        "",
        "export function notAType(): void {}",
        "",
      ].join("\n"),
      "src/module.ts": [
        'import type { Input, Header } from "./types.js";',
        'import { notAType } from "./types.js";',
        "",
        "export function merge(input: Input, header: Header): void {",
        "  notAType();",
        "  void input;",
        "  void header;",
        "}",
        "",
      ].join("\n"),
    });

    const types = collectImportedTypes(
      root,
      "src/module.ts",
      readFileSync(join(root, "src/module.ts"), "utf8"),
    );

    expect(types).toContain("export interface Input");
    expect(types).toContain("retry?: number | object;");
    expect(types).toContain("export type Header = Record<string, string>;");
    expect(types).not.toContain("notAType");
  });
});

describe("generateTests", () => {
  it("keeps the provider model and token counts from a failed attempt", async () => {
    const root = makeRoot({
      "src/alpha.ts": "export function alpha(x: number): number {\n  return x + 1;\n}\n",
    });
    const funcs = extractFunctions(
      "src/alpha.ts",
      readFileSync(join(root, "src/alpha.ts"), "utf8"),
    );
    const chat = async (): Promise<LlmResult> => {
      throw new LlmError(
        "model returned an empty answer: text was empty (HTTP 200, finish_reason: length)",
        200,
        {
          model: "accounts/fireworks/models/provider-reported",
          usage: { promptTokens: 900, completionTokens: 4096, reasoningTokens: 3_500, totalTokens: 4996 },
        },
      );
    };

    const report = await generateTests(root, funcs, { chat });

    expect(report.generated).toHaveLength(0);
    expect(report.failures[0]?.reason).toBe("model");
    expect(report.models).toContain("accounts/fireworks/models/provider-reported");
    expect(report.usage).toEqual({
      promptTokens: 900,
      completionTokens: 4096,
      reasoningTokens: 3_500,
      totalTokens: 4996,
    });
  });

  it(
    "writes one type-checking file per untested fixture function",
    async () => {
      const functions = [
        ...extractFunctions(
          "src/price.ts",
          readFileSync(join(fixtureRoot, "src/price.ts"), "utf8"),
        ).filter((func) => func.name === "applyDiscount"),
        ...extractFunctions(
          "src/coupon.ts",
          readFileSync(join(fixtureRoot, "src/coupon.ts"), "utf8"),
        ).filter((func) => func.name === "parseCoupon"),
      ];

      const report = await generateTests(fixtureRoot, functions, {
        chat: mockChat((_call, prompt) => {
          const { name, specifier } = describeFunction(prompt);
          return validTestFor(name, specifier);
        }),
      });

      expect(report.failures).toEqual([]);
      expect(report.generated.map((entry) => entry.path).sort()).toEqual([
        ".testgap/applyDiscount.testgap.test.ts",
        ".testgap/parseCoupon.testgap.test.ts",
      ]);
      for (const entry of report.generated) {
        expect(entry.attempts).toBe(1);
        expect(existsSync(join(fixtureRoot, entry.path))).toBe(true);
      }
    },
    60_000,
  );

  it(
    "repairs once with the compiler error and then keeps the fixed file",
    async () => {
      const root = makeRoot({
        "src/alpha.ts":
          "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      });
      const [func] = extractFunctions(
        "src/alpha.ts",
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      );
      expect(func).toBeDefined();

      const prompts: string[] = [];
      let captured = { name: "", specifier: "" };
      const chat = mockChat((call, prompt) => {
        prompts.push(prompt);
        if (call === 1) {
          captured = describeFunction(prompt);
          return `import { ${captured.name} } from "${captured.specifier}";\nexport const broken: number = "not a number";\n`;
        }
        return validTestFor(captured.name, captured.specifier);
      });

      const report = await generateTests(root, [func as ChangedFunction], {
        chat,
      });

      expect(report.failures).toEqual([]);
      expect(report.generated[0]?.attempts).toBe(2);
      expect(report.generated[0]?.repairAttempts).toBe(1);
      expect(report.generated[0]?.repaired).toBe(true);
      expect(report.testRepairs).toEqual([
        { id: "src/alpha.ts#add", repair_attempts: 1, repair_passes: 1, repaired: true },
      ]);
      const repairPrompt = prompts[1] ?? "";
      expect(repairPrompt).toContain("did not type-check");
      expect(repairPrompt).toContain("Compiler output");
      expect(repairPrompt).toMatch(/TS\d+/);
      expect(repairPrompt).toContain("Fix the type errors above");
    },
    60_000,
  );

  it(
    "keeps a test fixed on the second repair pass and drops one still broken after two",
    async () => {
      const source =
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const root = makeRoot({ "src/alpha.ts": source });
      const [first] = extractFunctions("src/alpha.ts", source);
      expect(first).toBeDefined();
      const add = first as ChangedFunction;

      const prompts: string[] = [];
      const chat = mockChat((call, prompt) => {
        prompts.push(prompt);
        if (call === 1) {
          return validTestFor(add.name, "../src/alpha.js").replace(
            "expect(typeof add).toBe(\"function\");",
            "const broken: number = \"not a number\";",
          );
        }
        if (call === 2) {
          return validTestFor(add.name, "../src/alpha.js").replace(
            "expect(typeof add).toBe(\"function\");",
            "const stillBroken: number = \"still not a number\";",
          );
        }
        return validTestFor(add.name, "../src/alpha.js");
      });

      const report = await generateTests(root, [add], { chat });

      expect(report.failures).toEqual([]);
      expect(report.generated[0]?.attempts).toBe(3);
      expect(report.generated[0]?.repairAttempts).toBe(1);
      expect(report.generated[0]?.repairPasses).toBe(2);
      expect(report.generated[0]?.repaired).toBe(true);
      expect(report.testRepairs).toEqual([
        { id: "src/alpha.ts#add", repair_attempts: 1, repair_passes: 2, repaired: true },
      ]);
      // The second pass sends only the remaining diagnostics and the current
      // test text, not the original module prompt.
      const secondPassPrompt = prompts[2] ?? "";
      expect(secondPassPrompt).toContain("did not type-check");
      expect(secondPassPrompt).toMatch(/TS\d+/);
      expect(secondPassPrompt).toContain("stillBroken");
      expect(secondPassPrompt).not.toContain("Module \`src/alpha.ts\`");
      expect(secondPassPrompt).not.toContain("Style sample");
    },
    60_000,
  );

  it(
    "drops a test that is still broken after two repair passes",
    async () => {
      const source =
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const root = makeRoot({ "src/alpha.ts": source });
      const [func] = extractFunctions("src/alpha.ts", source);
      expect(func).toBeDefined();

      const chat = mockChat(
        () => 'export const broken: number = "nope";\n',
      );

      const report = await generateTests(root, [func as ChangedFunction], {
        chat,
      });

      expect(report.generated).toEqual([]);
      expect(report.failures[0]?.reason).toBe("compile");
      expect(report.testRepairs).toEqual([
        { id: "src/alpha.ts#add", repair_attempts: 1, repair_passes: 2, repaired: false },
      ]);
    },
    60_000,
  );

  it(
    "repairs a type error with the declarations the error names",
    async () => {
      const moduleSource = [
        'import type { Input } from "./types.js";',
        "",
        "export function readRetry(input: Input): number {",
        "  return input.retry ?? 0;",
        "}",
        "",
      ].join("\n");
      const root = makeRoot({
        "src/types.ts":
          "export interface Input {\n  url: string;\n  retry?: number;\n}\n",
        "src/module.ts": moduleSource,
      });
      const [func] = extractFunctions("src/module.ts", moduleSource);
      expect(func).toBeDefined();

      const prompts: string[] = [];
      let captured = { name: "", specifier: "" };
      const chat = mockChat((call, prompt) => {
        prompts.push(prompt);
        if (call === 1) {
          captured = describeFunction(prompt);
          return [
            `import { ${captured.name} } from "${captured.specifier}";`,
            'import type { Input } from "../src/types.js";',
            "const bad: Input = 42;",
            "export { bad };",
            "",
          ].join("\n");
        }
        return validTestFor(captured.name, captured.specifier);
      });

      const report = await generateTests(root, [func as ChangedFunction], {
        chat,
      });

      expect(report.failures).toEqual([]);
      expect(report.generated[0]?.repairAttempts).toBe(1);
      expect(report.generated[0]?.repaired).toBe(true);
      expect(report.testRepairs).toEqual([
        { id: "src/module.ts#readRetry", repair_attempts: 1, repair_passes: 1, repaired: true },
      ]);
      const repairPrompt = prompts[1] ?? "";
      expect(repairPrompt).toContain("TS2322");
      expect(repairPrompt).toContain("Declarations of the types named in the errors");
      expect(repairPrompt).toContain("export interface Input");
      expect(repairPrompt).toContain("url: string;");
      expect(repairPrompt).toContain("retry?: number;");
      expect(repairPrompt).toContain("Fix the type errors above");
    },
    60_000,
  );

  it(
    "removes the file and reports a function that never type-checks",
    async () => {
      const source =
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const root = makeRoot({ "src/alpha.ts": source });
      const [func] = extractFunctions("src/alpha.ts", source);
      expect(func).toBeDefined();

      const report = await generateTests(root, [func as ChangedFunction], {
        chat: mockChat(() => "export const broken: number = \"nope\";\n"),
      });

      expect(report.generated).toEqual([]);
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0]?.reason).toBe("compile");
      expect(report.failures[0]?.error).toMatch(/TS\d+/);
      expect(existsSync(join(root, ".testgap/add.testgap.test.ts"))).toBe(false);
    },
    60_000,
  );

  it(
    "reports a truncated response with its own reason and keeps model and usage",
    async () => {
      const source =
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
      const root = makeRoot({ "src/alpha.ts": source });
      const [func] = extractFunctions("src/alpha.ts", source);
      expect(func).toBeDefined();
      let seenMaxTokens: number | undefined;

      const chat = mockChat(() => "import { it } from \"vitest\";\n", "length");
      const report = await generateTests(root, [func as ChangedFunction], {
        chat: async (options) => {
          seenMaxTokens = options.maxTokens;
          return chat(options);
        },
      });

      expect(report.generated).toEqual([]);
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0]?.reason).toBe("truncated");
      expect(report.failures[0]?.error).toContain("truncated");
      expect(report.models).toEqual(["mock-model"]);
      expect(report.usage.totalTokens).toBe(2);
      expect(seenMaxTokens).toBeGreaterThanOrEqual(4096);
      expect(existsSync(join(root, ".testgap/add.testgap.test.ts"))).toBe(false);
    },
    60_000,
  );

  it(
    "writes distinct files for same-named functions in different modules",
    async () => {
      const alpha = "export function calculate(value: number): number {\n  return value * 2;\n}\n";
      const beta = "export function calculate(value: number): number {\n  return value + 1;\n}\n";
      const root = makeRoot({
        "src/alpha.ts": alpha,
        "src/beta.ts": beta,
      });
      const functions = [
        ...extractFunctions("src/alpha.ts", alpha),
        ...extractFunctions("src/beta.ts", beta),
      ];
      expect(functions).toHaveLength(2);

      const report = await generateTests(root, functions, {
        chat: mockChat((_call, prompt) => {
          const { name, specifier } = describeFunction(prompt);
          return validTestFor(name, specifier);
        }),
      });

      expect(report.failures).toEqual([]);
      expect(report.generated).toHaveLength(2);
      const paths = report.generated.map((entry) => entry.path);
      expect(new Set(paths).size).toBe(2);
      for (const path of paths) {
        expect(existsSync(join(root, path))).toBe(true);
      }
    },
    60_000,
  );
});

describe("generation request defaults", () => {
  it("starts the first request at low reasoning effort with the larger budget", async () => {
    const source =
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const root = makeRoot({ "src/alpha.ts": source });
    const [func] = extractFunctions("src/alpha.ts", source);
    expect(func).toBeDefined();
    const calls: ChatOptions[] = [];
    const chat = async (options: ChatOptions): Promise<LlmResult> => {
      calls.push(options);
      return {
        text: validTestFor("add", "../src/alpha.js"),
        model: "mock-model",
        usage: { promptTokens: 1, completionTokens: 1, reasoningTokens: 0, totalTokens: 2 },
        ms: 0,
        finishReason: "stop",
      };
    };

    const report = await generateTests(root, [func as ChangedFunction], { chat });

    expect(report.failures).toEqual([]);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls[0]?.reasoningEffort).toBe("low");
    expect(calls[0]?.maxTokens).toBe(32_768);
  });
});

describe("per-function time budget", () => {
  it("skips a function once its budget is spent and records the budget reason", async () => {
    const source =
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const root = makeRoot({ "src/alpha.ts": source });
    const [func] = extractFunctions("src/alpha.ts", source);
    expect(func).toBeDefined();

    let clock = 1_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    let calls = 0;
    let seenDeadline: number | undefined;
    try {
      const report = await generateTests(root, [func as ChangedFunction], {
        functionBudgetMs: 50,
        chat: async (options) => {
          calls += 1;
          seenDeadline = options.deadlineMs;
          clock += 200;
          return {
            text: "export const broken: number = 'nope';\n",
            model: "mock-model",
            usage: { promptTokens: 1, completionTokens: 1, reasoningTokens: 0, totalTokens: 2 },
            ms: 0,
            finishReason: "stop",
            retryCount: 0,
            attempts: [],
          };
        },
      });

      expect(calls).toBe(1);
      expect(seenDeadline).toBe(1_050);
      expect(report.generated).toEqual([]);
      expect(report.failures).toHaveLength(1);
      expect(report.failures[0]?.reason).toBe("budget");
      expect(report.failures[0]?.error).toContain("time budget");
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("empty-answer retries in generation", () => {
  it("keeps no test and reports one model failure when three attempts are empty", async () => {
    const { chatComplete } = await import("../src/llm.js");
    const source =
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const root = makeRoot({ "src/alpha.ts": source });
    const [func] = extractFunctions("src/alpha.ts", source);
    expect(func).toBeDefined();

    const fetchMock = async () =>
      new Response(
        JSON.stringify({
          model: "model-empty",
          choices: [
            { message: { role: "assistant", content: "" }, finish_reason: "length" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 100, total_tokens: 105 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const report = await generateTests(root, [func as ChangedFunction], {
      chat: (options) =>
        chatComplete({
          ...options,
          apiKey: "placeholder",
          fetchImpl: fetchMock as typeof fetch,
          sleep: async () => {},
          log: () => {},
        }),
    });

    expect(report.generated).toEqual([]);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.reason).toBe("model");
    expect(report.failures[0]?.error).toContain("empty answer");
    expect(report.retryCount).toBe(2);
    expect(report.generationAttempts).toHaveLength(3);
    expect(report.usage.totalTokens).toBe(315);
    expect(existsSync(join(root, ".testgap/add.testgap.test.ts"))).toBe(false);
  });
});
