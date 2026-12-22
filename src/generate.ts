/**
 * Generates a Vitest test file for each untested changed function.
 *
 * For every function the pipeline sends a prompt containing the module source,
 * the function's span, the type and interface declarations the module imports
 * (so generated tests stop failing on imported types), one existing test as a
 * style sample and the import specifier the generated file must use. The model output is stripped of
 * markdown fences, written under `.testgap/` and type-checked with
 * `tsc --noEmit`; up to two repair passes feed the compiler errors (the first
 * also the declarations of the types they name) back to the same model. Files
 * that still fail are removed and reported. Every test records whether a
 * repair pass ran, how many passed ran, and whether the repaired version
 * type-checked.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import * as ts from "typescript";
import type { ChangedFunction } from "./functions.js";
import type { ChatMessage, ChatOptions, LlmResult, LlmUsage } from "./llm.js";
import { chatComplete, LlmError, TimeBudgetError } from "./llm.js";
import type { RunLogAttempt, RunLogTest } from "./runlog.js";
import { functionBudgetMs, maxTokens } from "./config.js";
import { findTestFiles } from "./untested.js";

/** How the generator talks to a model; injectable for tests and mocks. */
export type GenerateChat = (options: ChatOptions) => Promise<LlmResult>;

/** Options for a generation run. */
export interface GenerateOptions {
  /** Overrides the default `chatComplete` client. */
  readonly chat?: GenerateChat;
  readonly model?: string;
  readonly maxTokens?: number;
  /** Per-function wall-clock budget in milliseconds; overrides the default. */
  readonly functionBudgetMs?: number;
  /** Overrides the style sample picked from the repository's own tests. */
  readonly sampleTest?: string | null;
}

/** One successfully written and type-checked test file. */
export interface GeneratedTest {
  readonly func: ChangedFunction;
  /** Path of the written file, relative to the analysed root. */
  readonly path: string;
  readonly attempts: number;
  /** 1 when a repair pass produced this file, else 0. */
  readonly repairAttempts: number;
  /** How many repair passes ran for this test (0, 1 or 2). */
  readonly repairPasses: number;
  /** True when the repaired test passed the TypeScript check. */
  readonly repaired: boolean;
}

/** Why generation did not produce a test for a function. */
export type GenerateFailureReason = "truncated" | "compile" | "model" | "budget";

/** One function for which no type-checking test could be produced. */
export interface GenerateFailure {
  readonly func: ChangedFunction;
  readonly reason: GenerateFailureReason;
  readonly error: string;
}

/** Outcome of a generation run. */
export interface GenerateReport {
  readonly generated: readonly GeneratedTest[];
  readonly failures: readonly GenerateFailure[];
  /** Models the provider reported, in first-seen order. */
  readonly models: readonly string[];
  /** Token usage of every model call, including repair attempts. */
  readonly usage: LlmUsage;
  /** Token usage per reported model. */
  readonly usageByModel: Readonly<Record<string, LlmUsage>>;
  /** Per-test repair outcomes, one entry per attempted test. */
  readonly testRepairs: readonly RunLogTest[];
  /** Every provider attempt made by generation calls, in order. */
  readonly generationAttempts: readonly RunLogAttempt[];
  /** Retries inside generation calls; all attempts count as one generation. */
  readonly retryCount: number;
  readonly durationMs: number;
}

const MAX_ATTEMPTS = 3;
const SAMPLE_MAX_LINES = 60;

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

function slug(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/**
 * Where the generated test for one function is written, relative to root.
 *
 * The file name is `<function>.testgap.test.ts` while the function name is
 * unique in the batch. When two changed functions share a name (for example
 * `calculate` in two modules), the file name gains a slug of the function's
 * id, so every function still gets exactly one file and nothing is
 * overwritten.
 */
export function generatedTestPath(
  func: ChangedFunction,
  siblings: readonly ChangedFunction[] = [func],
): string {
  const safe = func.name.replace(/[^A-Za-z0-9_]/g, "_");
  const collision = siblings.some(
    (other) => other.id !== func.id && other.name === func.name,
  );
  const fileName = collision
    ? `${safe}__${slug(func.id)}.testgap.test.ts`
    : `${safe}.testgap.test.ts`;
  return toPosix(join(".testgap", fileName));
}

/** Resolves the unique output path of every function in one batch. */
export function resolveTestPaths(
  functions: readonly ChangedFunction[],
): Map<string, string> {
  const paths = new Map<string, string>();
  for (const func of functions) {
    paths.set(func.id, generatedTestPath(func, functions));
  }
  return paths;
}

/** The import specifier a generated test must use for the module. */
export function importSpecifierFor(func: ChangedFunction, testPath: string): string {
  const moduleJs = `${func.file.replace(/\.(m|c)?tsx?$/, "")}.js`;
  const rel = toPosix(relative(dirname(testPath), moduleJs));
  return rel.startsWith(".") ? rel : `./${rel}`;
}

/** Removes markdown fences a model may have wrapped its answer in. */
export function stripFences(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n?```$/;
  const match = fenced.exec(trimmed);
  return match === null ? trimmed : (match[1] ?? trimmed).trim();
}

function sliceLines(source: string, startLine: number, endLine: number): string {
  return source
    .split(/\r?\n/)
    .slice(startLine - 1, endLine)
    .join("\n");
}

function truncate(source: string, maxLines: number): string {
  const lines = source.split(/\r?\n/);
  const head = lines.slice(0, maxLines).join("\n");
  return lines.length > maxLines ? `${head}\n... (truncated)` : head;
}

/** Extensions tried when resolving a relative import to a file on disk. */
const MODULE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"] as const;

/** Source extensions a NodeNext-style `.js`/`.mjs`/`.cjs` import maps to. */
const JS_IMPORT_SOURCE: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

/**
 * Resolves a relative import specifier to a repository file, or null.
 *
 * Bare package and builtin specifiers are never followed: only files of the
 * analysed repository are reachable without its dependencies installed. A
 * NodeNext-style `.js` specifier resolves to its `.ts` source, the way the
 * compiler resolves it.
 */
function resolveImportedFile(
  root: string,
  fromFile: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const base = join(root, dirname(fromFile), specifier);
  const candidates: string[] = [];
  const specifierExtension = extname(specifier);
  const mapped = JS_IMPORT_SOURCE[specifierExtension];
  if (mapped !== undefined) {
    const stem = base.slice(0, base.length - specifierExtension.length);
    for (const extension of mapped) {
      candidates.push(`${stem}${extension}`);
      candidates.push(`${stem}.d.ts`);
    }
  }
  for (const extension of MODULE_EXTENSIONS) {
    candidates.push(`${base}${extension}`);
    candidates.push(join(base, `index${extension}`));
  }
  candidates.push(`${base}.d.ts`);
  candidates.push(join(base, "index.d.ts"));
  candidates.push(base);
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * The full text of every type alias and interface declaration the module
 * imports, resolved from the module's own imports.
 *
 * Only declarations are included: values the test could import stay out, since
 * the module source already tells the model what the module exports. Types
 * imported from outside the repository are not resolvable and are skipped.
 */
export function collectImportedTypes(
  root: string,
  moduleFile: string,
  moduleSource: string,
): string {
  const sourceFile = ts.createSourceFile(
    moduleFile,
    moduleSource,
    ts.ScriptTarget.Latest,
    true,
  );
  const wanted = new Map<string, string[]>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
    const clause = statement.importClause;
    const named = clause?.namedBindings;
    if (named === undefined || !ts.isNamedImports(named)) {
      continue;
    }
    for (const element of named.elements) {
      // `import { X as Input }` exports `X` but binds `Input`; the declaration
      // to resolve is the exported name.
      const imported = (element.propertyName ?? element.name).text;
      const list = wanted.get(specifier) ?? [];
      if (!list.includes(imported)) {
        list.push(imported);
      }
      wanted.set(specifier, list);
    }
  }

  const declarations: string[] = [];
  for (const [specifier, names] of wanted) {
    const file = resolveImportedFile(root, moduleFile, specifier);
    if (file === null) {
      continue;
    }
    let importedSource: string;
    try {
      importedSource = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const importedFile = ts.createSourceFile(
      file,
      importedSource,
      ts.ScriptTarget.Latest,
      true,
    );
    for (const statement of importedFile.statements) {
      if (
        (ts.isTypeAliasDeclaration(statement) ||
          ts.isInterfaceDeclaration(statement)) &&
        names.includes(statement.name.text)
      ) {
        declarations.push(
          importedSource.slice(statement.getFullStart(), statement.end).trim(),
        );
      }
    }
  }
  return declarations.join("\n\n");
}

/** Largest total size of the declarations attached to a repair prompt. */
const REPAIR_DECLARATIONS_MAX_CHARS = 4_096;

/** How far a repair follows relative imports from the generated test. */
const REPAIR_IMPORT_DEPTH = 3;

/**
 * Identifiers a compiler error names as types, quoted in the diagnostic text.
 */
export function typeNamesFromErrors(errors: readonly string[]): string[] {
  const names: string[] = [];
  for (const error of errors) {
    for (const match of error.matchAll(/'([^']+)'/g)) {
      // Strip generic arguments and array suffixes: 'Input<string>' -> 'Input'.
      const raw = (match[1] ?? "").replace(/<.*$/, "").replace(/\[\]$/, "").trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw) && !names.includes(raw)) {
        names.push(raw);
      }
    }
  }
  return names;
}

/**
 * The declarations of the types the compiler errors name, for the repair
 * prompt.
 *
 * Relative imports are followed from the generated test into the analysed
 * repository (its `.ts` sources or `.d.ts` declarations) and the matching
 * interface, type alias or function signature is taken, capped to a few KB.
 * Bare package imports are not followed.
 */
export function collectRepairDeclarations(
  root: string,
  testPath: string,
  testSource: string,
  errors: readonly string[],
): string {
  const names = typeNamesFromErrors(errors);
  if (names.length === 0) {
    return "";
  }
  const visited = new Set<string>([toPosix(testPath)]);
  const queue: { file: string; depth: number }[] = [];
  const enqueue = (sourceFile: ts.SourceFile, fromFile: string, depth: number) => {
    if (depth >= REPAIR_IMPORT_DEPTH) {
      return;
    }
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement)) {
        continue;
      }
      const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
      const resolved = resolveImportedFile(root, fromFile, specifier);
      if (resolved === null) {
        continue;
      }
      const relativePath = toPosix(relative(root, resolved));
      if (!visited.has(relativePath)) {
        visited.add(relativePath);
        queue.push({ file: relativePath, depth: depth + 1 });
      }
    }
  };
  enqueue(
    ts.createSourceFile(testPath, testSource, ts.ScriptTarget.Latest, true),
    testPath,
    0,
  );

  const declarations = new Map<string, string>();
  while (queue.length > 0) {
    const entry = queue.shift();
    if (entry === undefined) {
      break;
    }
    let text: string;
    try {
      text = readFileSync(join(root, entry.file), "utf8");
    } catch {
      continue;
    }
    const sourceFile = ts.createSourceFile(
      entry.file,
      text,
      ts.ScriptTarget.Latest,
      true,
    );
    for (const statement of sourceFile.statements) {
      if (
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement)
      ) {
        const name = statement.name.text;
        if (names.includes(name) && !declarations.has(name)) {
          declarations.set(
            name,
            text.slice(statement.getStart(sourceFile), statement.end).trim(),
          );
        }
      } else if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
        const name = statement.name.text;
        if (names.includes(name) && !declarations.has(name)) {
          // Only the signature: the body is not needed to type the call.
          const end =
            statement.body !== undefined
              ? statement.body.getStart(sourceFile)
              : statement.end;
          declarations.set(
            name,
            text.slice(statement.getStart(sourceFile), end).trim(),
          );
        }
      }
    }
    enqueue(sourceFile, entry.file, entry.depth);
  }

  const parts: string[] = [];
  let total = 0;
  for (const name of names) {
    const declaration = declarations.get(name);
    if (declaration === undefined) {
      continue;
    }
    if (total + declaration.length > REPAIR_DECLARATIONS_MAX_CHARS) {
      const room = REPAIR_DECLARATIONS_MAX_CHARS - total;
      if (room > 0) {
        parts.push(declaration.slice(0, room));
      }
      parts.push("... (truncated)");
      break;
    }
    parts.push(declaration);
    total += declaration.length;
  }
  return parts.join("\n\n");
}

/**
 * Builds the prompt messages for one function.
 *
 * Exposed for tests: the same prompt is what the CLI and the repair retry use.
 */
export function buildPrompt(
  func: ChangedFunction,
  moduleSource: string,
  importSpecifier: string,
  testPath: string,
  sampleTest: string | null,
  importedTypes = "",
): readonly ChatMessage[] {
  const span = sliceLines(moduleSource, func.startLine, func.endLine);
  const types =
    importedTypes.trim().length === 0
      ? ""
      : `
Imported type declarations this module uses (reference these types exactly):

\`\`\`ts
${importedTypes.trim()}
\`\`\`
`;
  const sample = sampleTest === null ? "" : `
Style sample, an existing test from this repository (follow its conventions):

\`\`\`ts
${truncate(sampleTest, SAMPLE_MAX_LINES)}
\`\`\`
`;

  return [
    {
      role: "system",
      content:
        "You write Vitest tests for TypeScript functions. " +
        "Reply with the raw TypeScript test file content only: no prose, " +
        "no markdown fences.",
    },
    {
      role: "user",
      content: `Module \`${func.file}\`:

\`\`\`ts
${moduleSource}
\`\`\`

Function under test: \`${func.name}\` (${func.kind}, exported, lines ${func.startLine}-${func.endLine}):

\`\`\`ts
${span}
\`\`\`
${types}
${sample}
Write one Vitest test file for that function.

Hard rules:
- The file will be saved as \`${testPath}\`. Import the function from "${importSpecifier}". Never invent other imports from the module.
- Test only the public behaviour of the function. Never mock the function under test, its module, timers or the network.
- Import \`describe\`, \`it\` and \`expect\` from "vitest".
- Cover the normal cases and the error cases. The test must compile with strict TypeScript and must not depend on files outside the module.
- Output the complete TypeScript file content only.`,
    },
  ];
}

function buildRepairPrompt(
  func: ChangedFunction,
  previousOutput: string,
  errors: readonly string[],
  declarations: string,
): readonly ChatMessage[] {
  const types =
    declarations.trim().length === 0
      ? ""
      : `
Declarations of the types named in the errors, from this repository:

\`\`\`ts
${declarations.trim()}
\`\`\`
`;
  return [
    {
      role: "user",
      content: `Your previous test file for \`${func.name}\` did not type-check.

Compiler output:

\`\`\`
${errors.join("\n")}
\`\`\`
${types}
Previous output:

\`\`\`ts
${previousOutput}
\`\`\`

Fix the type errors above and keep the test's behaviour. Rewrite the complete test file so it type-checks. Reply with the raw TypeScript file content only.`,
    },
  ];
}

function formatDiagnostic(diagnostic: ts.Diagnostic): string {
  const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  if (diagnostic.file !== undefined && diagnostic.start !== undefined) {
    const position = diagnostic.file.getLineAndCharacterOfPosition(
      diagnostic.start,
    );
    return `${diagnostic.file.fileName}(${position.line + 1},${
      position.character + 1
    }): error TS${diagnostic.code}: ${text}`;
  }
  return `error TS${diagnostic.code}: ${text}`;
}

/**
 * Type-checks one generated file with the TypeScript compiler API.
 *
 * The compiler is bundled into the build, so this works without any
 * `node_modules` of its own.
 */
const BASE_COMPILER_OPTIONS: ts.CompilerOptions = {
  noEmit: true,
  strict: true,
  exactOptionalPropertyTypes: true,
  noUncheckedIndexedAccess: true,
  noImplicitOverride: true,
  target: ts.ScriptTarget.ES2023,
  lib: ["lib.es2023.d.ts"],
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  skipLibCheck: true,
  forceConsistentCasingInFileNames: true,
};

/**
 * Compiler options for the analysed project, when it ships a tsconfig.
 *
 * Real projects rely on their own `lib`, `types`, `paths` and module settings;
 * ignoring them makes correct generated tests look broken. The generated file
 * is still never emitted.
 */
function projectCompilerOptions(root: string): ts.CompilerOptions | null {
  const configPath = join(root, "tsconfig.json");
  if (!existsSync(configPath)) {
    return null;
  }
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error !== undefined) {
    return null;
  }
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config ?? {},
    ts.sys,
    root,
  );
  return parsed.options;
}

const MISSING_MODULE = /^Cannot find module '([^']+)'/;

/**
 * Drops "cannot find module" diagnostics for bare package or builtin imports.
 *
 * The analysed project's dependencies are not installed in the throwaway
 * tree, so their types cannot be checked; the runtime resolves them normally.
 * Missing relative modules stay errors, because those are real mistakes.
 */
function isIgnorableDiagnostic(diagnostic: ts.Diagnostic): boolean {
  if (diagnostic.code !== 2307) {
    return false;
  }
  const text = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  const match = MISSING_MODULE.exec(text);
  const specifier = match?.[1] ?? "";
  return specifier.length > 0 && !specifier.startsWith(".");
}

function diagnosticsFor(
  rootNames: readonly string[],
  options: ts.CompilerOptions,
): ts.Diagnostic[] {
  const program = ts.createProgram({ rootNames, options });
  return ts
    .getPreEmitDiagnostics(program)
    .filter((diagnostic) => !isIgnorableDiagnostic(diagnostic));
}

/**
 * Type-checks one generated file with the TypeScript compiler API.
 *
 * Only diagnostics whose file is the generated test file itself are counted;
 * diagnostics in the target repository's own sources (for example its
 * pre-existing TS7006, TS2339 or TS2375 errors) are ignored, so they never
 * reject a good generated test.
 *
 * The compiler is bundled into the build, so this works without any
 * `node_modules` of its own.
 */
/** Name of the generated, throwaway tsconfig placed next to the test. */
const GENERATED_TSCONFIG = "tsconfig.testgap.json";

/**
 * Root files and compiler options for type-checking the generated test.
 *
 * When the project ships a tsconfig, a generated tsconfig next to the test
 * extends it and re-aims `rootDir` at the repository root while listing the
 * test as its only input, so a generated test that lives outside the
 * project's own `rootDir` (`.testgap/` next to `src/`) no longer fails with
 * TS6059 - while the project's own paths, lib and strict flags stay in force.
 * Without a project tsconfig the base options are used unchanged.
 */
function testProgramInputs(
  root: string,
  file: string,
): { rootNames: string[]; options: ts.CompilerOptions } {
  const testFile = join(root, file);
  const baseOptions: ts.CompilerOptions = {
    ...BASE_COMPILER_OPTIONS,
    noEmit: true,
    skipLibCheck: true,
  };
  if (projectCompilerOptions(root) === null) {
    return { rootNames: [testFile], options: baseOptions };
  }
  const testDir = join(root, dirname(file));
  const configPath = join(testDir, GENERATED_TSCONFIG);
  const generated = {
    extends: toPosix(relative(testDir, join(root, "tsconfig.json"))),
    compilerOptions: {
      rootDir: toPosix(relative(testDir, root)) || ".",
    },
    files: [toPosix(relative(testDir, testFile))],
  };
  writeFileSync(configPath, JSON.stringify(generated));
  try {
    const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(
      configFile.config ?? {},
      ts.sys,
      testDir,
    );
    const options: ts.CompilerOptions = {
      ...baseOptions,
      ...parsed.options,
      noEmit: true,
      skipLibCheck: true,
    };
    return {
      rootNames:
        parsed.fileNames.length > 0 ? parsed.fileNames : [testFile],
      options,
    };
  } finally {
    rmSync(configPath, { force: true });
  }
}

export function typeCheck(root: string, file: string): string[] {
  const testPath = resolve(join(root, file));
  const programInputs = testProgramInputs(root, file);
  return diagnosticsFor(programInputs.rootNames, programInputs.options)
    .filter(
      (diagnostic) =>
        diagnostic.file !== undefined &&
        resolve(diagnostic.file.fileName) === testPath,
    )
    .map(formatDiagnostic);
}

function readSampleTest(root: string, override: string | null): string | null {
  if (override !== null && override !== undefined) {
    return readFileSync(join(root, override), "utf8");
  }
  const [first] = findTestFiles(root);
  if (first === undefined) {
    return null;
  }
  try {
    return readFileSync(join(root, first), "utf8");
  } catch {
    return null;
  }
}

const EMPTY_USAGE: LlmUsage = {
  promptTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0,
};

function addUsage(left: LlmUsage, right: LlmUsage): LlmUsage {
  return {
    promptTokens: left.promptTokens + right.promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

/**
 * Generates, type-checks and writes one test file per function.
 *
 * Every function gets at most one repair retry after the first
 * type-check failure; a file that still fails is deleted and reported.
 */
export async function generateTests(
  root: string,
  functions: readonly ChangedFunction[],
  options: GenerateOptions = {},
): Promise<GenerateReport> {
  const chat = options.chat ?? chatComplete;
  const sampleTest =
    options.sampleTest === undefined
      ? readSampleTest(root, null)
      : options.sampleTest;

  const generated: GeneratedTest[] = [];
  const failures: GenerateFailure[] = [];
  const testRepairs: RunLogTest[] = [];
  const testPaths = resolveTestPaths(functions);
  const runStarted = Date.now();
  const models: string[] = [];
  const generationAttempts: RunLogAttempt[] = [];
  let retryCount = 0;
  const usageByModel: Record<string, LlmUsage> = {};
  let usage: LlmUsage = { ...EMPTY_USAGE };

  for (const func of functions) {
    const testPath = testPaths.get(func.id) ?? generatedTestPath(func);
    const importSpecifier = importSpecifierFor(func, testPath);
    const budgetMs = options.functionBudgetMs ?? functionBudgetMs();
    const deadline =
      budgetMs > 0 ? Date.now() + budgetMs : undefined;

    let moduleSource: string;
    try {
      moduleSource = readFileSync(join(root, func.file), "utf8");
    } catch (error) {
      failures.push({
        func,
        reason: "model",
        error: `cannot read ${func.file}: ${(error as Error).message}`,
      });
      continue;
    }

    const importedTypes = collectImportedTypes(root, func.file, moduleSource);
    let messages: readonly ChatMessage[] = buildPrompt(
      func,
      moduleSource,
      importSpecifier,
      testPath,
      sampleTest,
      importedTypes,
    );

    let lastErrors: string[] = [];
    let done = false;
    let truncated = false;
    let modelFailed = false;
    let budgetSpent = false;
    let repairAttempted = false;
    let repaired = false;
    let repairPasses = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !done; attempt += 1) {
      if (deadline !== undefined && Date.now() >= deadline) {
        // The function's time budget is spent: skip it instead of starting
        // another model call.
        budgetSpent = true;
        break;
      }
      if (attempt > 1) {
        // At most two repair passes per test; never an unbounded loop.
        repairAttempted = true;
        repairPasses = attempt - 1;
      }
      let answer: LlmResult;
      try {
        answer = await chat({
          messages,
          maxTokens: options.maxTokens ?? maxTokens(),
          temperature: 0,
          reasoningEffort: "low",
          ...(options.model === undefined ? {} : { model: options.model }),
          ...(deadline === undefined ? {} : { deadlineMs: deadline }),
        });
      } catch (error) {
        // A failed attempt (for example an empty answer cut off at the token
        // budget) can still carry the model and token usage the provider
        // reported; keep them so the run log never loses provider counts.
        if (error instanceof LlmError) {
          if (error.usage !== undefined) {
            const reported = error.model;
            usage = addUsage(usage, error.usage);
            if (reported !== undefined) {
              if (!models.includes(reported)) {
                models.push(reported);
              }
              usageByModel[reported] = addUsage(
                usageByModel[reported] ?? EMPTY_USAGE,
                error.usage,
              );
            }
          } else if (error.model !== undefined && !models.includes(error.model)) {
            models.push(error.model);
          }
          if (error.attempts !== undefined) {
            retryCount += error.retryCount ?? 0;
            for (const attempt of error.attempts) {
              generationAttempts.push({
                model: attempt.model,
                finish_reason: attempt.finishReason,
                empty: attempt.empty ?? false,
                tokens: attempt.usage.totalTokens,
              });
            }
          }
        }
        if (error instanceof TimeBudgetError) {
          budgetSpent = true;
          break;
        }
        modelFailed = true;
        failures.push({
          func,
          reason: "model",
          error: (error as Error).message,
        });
        break;
      }
      retryCount += answer.retryCount ?? 0;
      for (const attempt of answer.attempts ?? []) {
        generationAttempts.push({
          model: attempt.model,
          finish_reason: attempt.finishReason,
          empty: attempt.empty ?? false,
          tokens: attempt.usage.totalTokens,
        });
      }
      usage = addUsage(usage, answer.usage);
      if (!models.includes(answer.model)) {
        models.push(answer.model);
      }
      usageByModel[answer.model] = addUsage(
        usageByModel[answer.model] ?? EMPTY_USAGE,
        answer.usage,
      );

      if (answer.finishReason === "length") {
        // The output was cut off at the token budget even after the client
        // retried once with the budget raised to the cap and low reasoning
        // effort. This is neither a compile nor a test failure, so it gets its
        // own reason.
        truncated = true;
        break;
      }

      const source = stripFences(answer.text);
      const absolute = join(root, testPath);
      mkdirSync(dirname(absolute), { recursive: true });
      writeFileSync(absolute, source.endsWith("\n") ? source : `${source}\n`);

      lastErrors = typeCheck(root, testPath);
      if (lastErrors.length === 0) {
        repaired = attempt > 1;
        generated.push({
          func,
          path: testPath,
          attempts: attempt,
          repairAttempts: attempt > 1 ? 1 : 0,
          repairPasses: attempt - 1,
          repaired,
        });
        done = true;
        continue;
      }
      if (attempt < MAX_ATTEMPTS) {
        if (attempt === 1) {
          const declarations = collectRepairDeclarations(
            root,
            testPath,
            source,
            lastErrors,
          );
          messages = [
            ...messages,
            ...buildRepairPrompt(func, source, lastErrors, declarations),
          ];
        } else {
          // Second and last pass: send only the remaining diagnostics and
          // the current test text, not the whole transcript again.
          messages = buildRepairPrompt(func, source, lastErrors, "");
        }
      }
    }
    testRepairs.push({
      id: func.id,
      repair_attempts: repairAttempted ? 1 : 0,
      repair_passes: repairPasses,
      repaired,
    });

    if (!done) {
      rmSync(join(root, testPath), { force: true });
      if (modelFailed) {
        // The model failure was already recorded above.
      } else if (budgetSpent) {
        failures.push({
          func,
          reason: "budget",
          error: `generation time budget spent (${budgetMs} ms); function skipped`,
        });
      } else if (truncated) {
        failures.push({
          func,
          reason: "truncated",
          error:
            "response truncated: output hit the token budget even after one doubled-budget retry",
        });
      } else {
        failures.push({
          func,
          reason: "compile",
          error: lastErrors.join("\n") || "no output produced",
        });
      }
    }
  }

  return {
    generated,
    failures,
    models,
    usage,
    usageByModel,
    testRepairs,
    generationAttempts,
    retryCount,
    durationMs: Date.now() - runStarted,
  };
}

// Re-exported so callers need only this module for the generation pipeline.
export type { ChatMessage, ChatOptions, LlmResult };
