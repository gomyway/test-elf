/**
 * Git integration: diff two refs and materialise a ref into a temp tree.
 *
 * `git diff base...head` gives the change set; the head tree is extracted with
 * `git archive` into a throwaway directory so analysis, generation and the
 * test run all see exactly the committed head, never a dirty working tree.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A git command failed. */
export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

function runGit(root: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const message = `${result.stderr ?? ""}`.trim();
    throw new GitError(
      message.length > 0 ? message : `git ${args.join(" ")} failed`,
    );
  }
  return result.stdout ?? "";
}

/** Returns the unified diff for `base...head` (merge-base comparison). */
/** Counts the tracked files in the repository at `root`, or null when it is not a git repository. */
export function trackedFileCount(root: string): number | null {
  const result = spawnSync("git", ["-C", root, "ls-files"], {
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0) {
    return null;
  }
  const listed = `${result.stdout ?? ""}`.trim();
  return listed.length === 0 ? 0 : listed.split("\n").length;
}

export function gitDiff(root: string, base: string, head: string): string {
  return runGit(root, [
    "diff",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    `${base}...${head}`,
  ]);
}

/** Extracts `ref` into a fresh temporary directory and returns its path. */
export function materializeRef(root: string, ref: string): string {
  const archive = spawnSync("git", ["-C", root, "archive", ref], {
    maxBuffer: 512 * 1024 * 1024,
  });
  if (archive.status !== 0) {
    const message = `${archive.stderr?.toString() ?? ""}`.trim();
    throw new GitError(
      message.length > 0 ? message : `git archive ${ref} failed`,
    );
  }
  const destination = mkdtempSync(join(tmpdir(), "testgap-ref-"));
  const extract = spawnSync("tar", ["-x", "-C", destination], {
    input: archive.stdout,
  });
  if (extract.status !== 0) {
    rmSync(destination, { recursive: true, force: true });
    throw new GitError(`could not extract ${ref} into a temporary tree`);
  }
  return destination;
}

/** Deletes a tree created by `materializeRef`. */
export function removeMaterialized(destination: string): void {
  rmSync(destination, { recursive: true, force: true });
}
