/**
 * Locates runtime dependencies (Vitest and TypeScript).
 *
 * They are declared dependencies, so npm may hoist them into a shared
 * `node_modules` next to this package rather than under it. Resolution goes
 * through Node's own resolver, so a hoisted install works the same as a
 * nested one.
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";

const require = createRequire(import.meta.url);

/** Absolute path of an installed package's root directory. */
export function packageRoot(name: string): string {
  const resolved = require.resolve(name);
  let directory = dirname(resolved);
  while (directory !== dirname(directory)) {
    if (existsSync(join(directory, "package.json"))) {
      return directory;
    }
    directory = dirname(directory);
  }
  throw new Error(`cannot locate the ${name} package`);
}

/** Absolute path of the Vitest executable script. */
export function vitestBin(): string {
  return join(packageRoot("vitest"), "vitest.mjs");
}

/** Resolves a package, or null when it is not installed. */
export function tryResolve(name: string): string | null {
  try {
    return require.resolve(name);
  } catch {
    return null;
  }
}

/**
 * The `node_modules` directory that holds the runtime dependencies.
 *
 * This is symlinked into throwaway workspaces so tests can import `vitest`
 * exactly as they would in the analysed project.
 */
export function modulesDirectory(): string {
  const parent = dirname(packageRoot("vitest"));
  if (basename(parent) === "node_modules") {
    return parent;
  }
  const local = join(parent, "node_modules");
  return existsSync(local) ? local : parent;
}
