/**
 * Maps changed line ranges onto the functions they touch.
 *
 * Uses the TypeScript compiler API so the mapping follows real syntax rather
 * than regular expressions. Recognised declarations:
 *
 * - `export function name(...)`            -> kind "function"
 * - `const name = (...) => ...`            -> kind "arrow" (exported or not,
 *   including generic and async arrow consts)
 * - `export class C { name(...) {} }`      -> kind "method"
 *
 * Exported function declarations and class methods are reported; arrow consts
 * are reported whether exported or not, because real code often keeps the
 * changed implementation in an unexported const.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as ts from "typescript";
import type { DiffFile, LineRange } from "./diff.js";

/** How a changed function was declared. */
export type FunctionKind = "function" | "arrow" | "method";

/** A function touched by the diff. */
export interface ChangedFunction {
  /** Stable identifier, `<file>#<name>` (methods use `<file>#<Class>.<name>`). */
  readonly id: string;
  /** Path relative to the analysed root, e.g. `src/price.ts`. */
  readonly file: string;
  /** Declared name. */
  readonly name: string;
  readonly kind: FunctionKind;
  /** Owning class for methods, otherwise `null`. */
  readonly className: string | null;
  /** First line of the declaration, 1-based. */
  readonly startLine: number;
  /** Last line of the declaration, 1-based. */
  readonly endLine: number;
  /**
   * Whether the function is reachable from outside its module: exported
   * declarations and methods of exported classes are `true`, unexported
   * arrow consts are `false`. Only exported functions are selected as test
   * targets; module-private ones are skipped with a logged reason.
   */
  readonly exported?: boolean;
}

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"] as const;

/** Name segments that mark a file as a test file (`*.test.*`, `*.spec.*`). */
const TEST_NAME_SEGMENTS = new Set(["test", "spec", "test-prop", "test-d"]);

/** Folder segments that hold tests or test-support code. */
const TEST_FOLDERS = new Set(["__tests__", "test", "tests"]);

/** Setup and configuration files of the test runners. */
const TEST_SETUP_PREFIXES = [
  "vitest.config",
  "vitest.setup",
  "jest.config",
  "jest.setup",
  "jest.teardown",
  "setupTests",
];

function toPosix(path: string): string {
  return path.split("\\").join("/");
}

/**
 * Whether a path looks like a test file: `name.test.*`, `name.spec.*`,
 * `name.test-prop.*` or `name.test-d.*`.
 */
export function isTestFile(path: string): boolean {
  const parts = toPosix(path).split("/").pop()?.split(".") ?? [];
  if (parts.length < 2) {
    return false;
  }
  // The final part is the extension; a test segment needs a name part before
  // it, so a plain `test.ts` is not treated as a test file.
  parts.pop();
  const firstTestSegment = parts.findIndex((part) =>
    TEST_NAME_SEGMENTS.has(part),
  );
  return firstTestSegment > 0;
}

/**
 * Whether a path is a test or test-support file and must never be mapped as
 * changed source: test files (`*.test.*`, `*.spec.*`, `*.test-prop.*`,
 * `*.test-d.*`), anything under `__tests__/`, `test/` or `tests/` folders,
 * and vitest or jest setup files. Test helpers live in these files; mapping
 * them as source only produces tests that test the helpers.
 */
export function isTestSupportFile(path: string): boolean {
  const posix = toPosix(path);
  if (isTestFile(posix)) {
    return true;
  }
  const segments = posix.split("/");
  const basename = segments[segments.length - 1] ?? "";
  if (
    segments.some(
      (segment, index) =>
        index < segments.length - 1 && TEST_FOLDERS.has(segment),
    ) ||
    TEST_SETUP_PREFIXES.some((prefix) => basename.startsWith(prefix))
  ) {
    return true;
  }
  return false;
}

/** Whether a path is a TypeScript source file. */
export function isSourceFile(path: string): boolean {
  return SOURCE_EXTENSIONS.some((extension) => path.endsWith(extension));
}

function hasExportModifier(node: ts.Node): boolean {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    )
  );
}

function lineOf(sourceFile: ts.SourceFile, position: number): number {
  return sourceFile.getLineAndCharacterOfPosition(position).line + 1;
}

function spanOf(
  sourceFile: ts.SourceFile,
  node: ts.Node,
): { startLine: number; endLine: number } {
  const start = node.getStart(sourceFile);
  const end = Math.max(start, node.getEnd() - 1);
  return {
    startLine: lineOf(sourceFile, start),
    endLine: lineOf(sourceFile, end),
  };
}

function makeFunction(
  file: string,
  sourceFile: ts.SourceFile,
  node: ts.Node,
  name: string,
  kind: FunctionKind,
  className: string | null,
  exported: boolean,
): ChangedFunction {
  const span = spanOf(sourceFile, node);
  const qualified = className === null ? name : `${className}.${name}`;
  return {
    id: `${file}#${qualified}`,
    file,
    name,
    kind,
    className,
    startLine: span.startLine,
    endLine: span.endLine,
    exported,
  };
}

function collectFromStatement(
  file: string,
  sourceFile: ts.SourceFile,
  statement: ts.Statement,
  out: ChangedFunction[],
): void {
  if (ts.isFunctionDeclaration(statement)) {
    if (
      statement.name !== undefined &&
      statement.body !== undefined &&
      hasExportModifier(statement)
    ) {
      out.push(
        makeFunction(file, sourceFile, statement, statement.name.text, "function", null, true),
      );
    }
    return;
  }

  if (ts.isVariableStatement(statement)) {
    // Arrow-function consts are mapped whether exported or not: real code
    // often keeps the changed implementation in an unexported const such as
    // `const deepMergeInternal = <T>(...) => ...`. Only exported ones are
    // selected as test targets; unexported ones are skipped as private.
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer;
      if (
        initializer !== undefined &&
        (ts.isArrowFunction(initializer) ||
          ts.isFunctionExpression(initializer)) &&
        ts.isIdentifier(declaration.name)
      ) {
        out.push(
          makeFunction(
            file,
            sourceFile,
            declaration,
            declaration.name.text,
            "arrow",
            null,
            hasExportModifier(statement),
          ),
        );
      }
    }
    return;
  }

  if (ts.isClassDeclaration(statement) && hasExportModifier(statement)) {
    const className = statement.name?.text ?? "default";
    for (const member of statement.members) {
      if (
        ts.isMethodDeclaration(member) &&
        member.body !== undefined &&
        !ts.isPrivateIdentifier(member.name) &&
        (ts.isIdentifier(member.name) || ts.isStringLiteral(member.name))
      ) {
        out.push(
          makeFunction(
            file,
            sourceFile,
            member,
            member.name.text,
            "method",
            className,
            true,
          ),
        );
      }
    }
  }
}

/** Extracts every exported function-like declaration from a source string. */
export function extractFunctions(
  file: string,
  source: string,
): ChangedFunction[] {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const out: ChangedFunction[] = [];
  for (const statement of sourceFile.statements) {
    collectFromStatement(file, sourceFile, statement, out);
  }
  return out;
}

/** Whether a function's line span overlaps any of the given ranges. */
export function intersectsRanges(
  func: ChangedFunction,
  ranges: readonly LineRange[],
): boolean {
  return ranges.some(
    (range) => range.start <= func.endLine && func.startLine <= range.end,
  );
}

/** Escapes a name for use in a word-boundary regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Finds an exported function in the same module that calls `func`, so a
 * changed module-private function can be tested through its exported caller.
 *
 * Returns the caller's `ChangedFunction`, or null when no exported function
 * in the module calls it. The first exported caller in source order wins.
 */
export function exportedCallerOf(
  source: string,
  func: ChangedFunction,
): ChangedFunction | null {
  const lines = source.split(/\r?\n/);
  const callPattern = new RegExp(`\\b${escapeRegExp(func.name)}\\s*\\(`);
  for (const candidate of extractFunctions(func.file, source)) {
    if (candidate.exported === false || candidate.id === func.id) {
      continue;
    }
    const body = lines
      .slice(candidate.startLine - 1, candidate.endLine)
      .join("\n");
    if (callPattern.test(body)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Returns the exported functions the diff touches, read from the new side of
 * each changed file under `root`.
 *
 * Test and test-support files are skipped: they are the thing doing the
 * testing (or helping it), never the source under test. For a hunk
 * that only deletes lines the new side has no added range to anchor on, so the
 * removed range is used instead, which is close enough for deletion-only
 * edits inside a function body.
 */
export function changedFunctions(
  root: string,
  diff: readonly DiffFile[],
): ChangedFunction[] {
  const found: ChangedFunction[] = [];
  for (const file of diff) {
    const path = file.newPath;
    if (path === null || !isSourceFile(path) || isTestSupportFile(path)) {
      continue;
    }
    const ranges =
      file.addedRanges.length > 0 ? file.addedRanges : file.removedRanges;
    if (ranges.length === 0) {
      continue;
    }
    let source: string;
    try {
      source = readFileSync(join(root, path), "utf8");
    } catch {
      continue;
    }
    for (const func of extractFunctions(path, source)) {
      if (intersectsRanges(func, ranges)) {
        found.push(func);
      }
    }
  }
  return found.sort(
    (a, b) => a.file.localeCompare(b.file) || a.startLine - b.startLine,
  );
}
