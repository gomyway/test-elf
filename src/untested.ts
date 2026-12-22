/**
 * Decides which changed functions are already tested.
 *
 * A function counts as tested when a test file imports it from its module and
 * calls it. That is deliberately conservative: a test file that merely imports
 * the module, or a test that names the function in a string, does not count,
 * because it does not prove the function's behaviour is exercised.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, sep } from "node:path";
import * as ts from "typescript";
import { isSourceFile, isTestFile } from "./functions.js";
import type { ChangedFunction } from "./functions.js";

/** Testing status of one changed function. */
export interface FunctionUsage {
  readonly function: ChangedFunction;
  /** Test files that import and call the function. */
  readonly testFiles: readonly string[];
  readonly tested: boolean;
}

interface ImportedName {
  readonly importedName: string;
  readonly localName: string;
}

interface TestReference {
  /** Test file, relative to the analysed root. */
  readonly testFile: string;
  /** Module the import points at, relative to the analysed root. */
  readonly modulePath: string;
  readonly imported: readonly ImportedName[];
}

interface CallSites {
  /** Identifiers called directly, e.g. `clamp(...)`. */
  readonly identifiers: ReadonlySet<string>;
  /** Member calls, e.g. `util.clamp(...)`. */
  readonly members: ReadonlySet<string>;
}

const SKIP_DIRECTORIES = new Set([
  "node_modules",
  ".git",
  "dist",
  "coverage",
  ".testgap",
]);

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

/**
 * Lists every regular file under `directory`, walking it by hand.
 *
 * Directories named node_modules or .git are skipped at any depth, and
 * symlinked entries are never descended into (their Dirent type comes from
 * lstat, not stat), so a node_modules symlink loop or a symlinked source
 * directory pointing at a parent cannot make the search recurse forever.
 * Unreadable directories are skipped rather than failing the search.
 */
function walkFiles(directory: string): string[] {
  const files: string[] = [];
  const visit = (current: string): void => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRECTORIES.has(entry.name)) {
          visit(path);
        }
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  };
  visit(directory);
  return files;
}

/** Lists test files under `root`, as paths relative to `root`. */
export function findTestFiles(root: string): string[] {
  return walkFiles(root)
    .map((path) => toPosix(relative(root, path)))
    .filter((path) => isTestFile(path))
    .sort();
}

function resolveModulePath(
  root: string,
  fromFile: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  let base = normalize(join(dirname(fromFile), specifier));
  base = toPosix(base);
  const stripped = base.replace(/\.(m|c)?jsx?$/, "");
  const candidates = [
    stripped,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.cts`,
    `${stripped}/index.ts`,
    `${stripped}/index.tsx`,
  ];
  for (const candidate of candidates) {
    if (isSourceFile(candidate) && existsSync(join(root, candidate))) {
      return candidate;
    }
  }
  return null;
}

function parseTestFile(
  root: string,
  testFile: string,
): { references: TestReference[]; calls: CallSites } {
  const sourceFile = ts.createSourceFile(
    testFile,
    readFileSync(join(root, testFile), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  const byModule = new Map<string, ImportedName[]>();

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    const specifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(specifier)) {
      continue;
    }
    const resolved = resolveModulePath(root, testFile, specifier.text);
    if (resolved === null) {
      continue;
    }
    const imported = byModule.get(resolved) ?? [];
    byModule.set(resolved, imported);

    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly) {
      continue;
    }
    if (clause.name !== undefined) {
      imported.push({ importedName: "default", localName: clause.name.text });
    }
    const bindings = clause.namedBindings;
    if (bindings === undefined) {
      continue;
    }
    if (ts.isNamespaceImport(bindings)) {
      imported.push({ importedName: "*", localName: bindings.name.text });
    } else {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) {
          continue;
        }
        imported.push({
          importedName: (element.propertyName ?? element.name).text,
          localName: element.name.text,
        });
      }
    }
  }

  return {
    references: [...byModule.entries()].map(([modulePath, imported]) => ({
      testFile,
      modulePath,
      imported,
    })),
    calls: collectCallSites(sourceFile),
  };
}

function collectCallSites(sourceFile: ts.SourceFile): CallSites {
  const identifiers = new Set<string>();
  const members = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) {
        identifiers.add(callee.text);
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression)
      ) {
        members.add(`${callee.expression.text}.${callee.name.text}`);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { identifiers, members };
}

function isCalled(
  reference: TestReference,
  callSites: CallSites,
  func: ChangedFunction,
): boolean {
  if (reference.modulePath !== func.file) {
    return false;
  }
  return reference.imported.some((entry) => {
    if (entry.importedName === "*") {
      return callSites.members.has(`${entry.localName}.${func.name}`);
    }
    return (
      entry.importedName === func.name && callSites.identifiers.has(entry.localName)
    );
  });
}

/** Reports, for each changed function, which test files import and call it. */
export function analyzeUsage(
  root: string,
  functions: readonly ChangedFunction[],
): FunctionUsage[] {
  const testFiles = findTestFiles(root);
  const references: { reference: TestReference; calls: CallSites }[] = [];
  for (const testFile of testFiles) {
    const parsed = parseTestFile(root, testFile);
    for (const reference of parsed.references) {
      references.push({ reference, calls: parsed.calls });
    }
  }

  return functions.map((func) => {
    const testFilesForFunction = references
      .filter(({ reference, calls }) => isCalled(reference, calls, func))
      .map(({ reference }) => reference.testFile);
    return {
      function: func,
      testFiles: testFilesForFunction,
      tested: testFilesForFunction.length > 0,
    };
  });
}
