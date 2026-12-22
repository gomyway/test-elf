import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  gitDiff,
  materializeRef,
  removeMaterialized,
} from "../src/git.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const script = join(repoRoot, "scripts/fixture-repo.sh");

const temporaryDirectories: string[] = [];

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory !== undefined) {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "testgap-git-"));
  temporaryDirectories.push(directory);
  return directory;
}

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr ?? ""}`);
  }
  return result.stdout ?? "";
}

function makeTwoCommitRepo(): string {
  const repo = join(makeDirectory(), "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "fixture");
  writeFileSync(join(repo, "value.ts"), "export const value = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  writeFileSync(join(repo, "value.ts"), "export const value = 2;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "head");
  return repo;
}

describe("gitDiff", () => {
  it("returns the unified diff between two refs", () => {
    const repo = makeTwoCommitRepo();

    const diff = gitDiff(repo, "HEAD~1", "HEAD");

    expect(diff).toContain("diff --git a/value.ts b/value.ts");
    expect(diff).toContain("+export const value = 2;");
    expect(diff).toContain("-export const value = 1;");
  });
});

describe("materializeRef", () => {
  it("extracts the committed tree of a ref", () => {
    const repo = makeTwoCommitRepo();

    const tree = materializeRef(repo, "HEAD");

    expect(readFileSync(join(tree, "value.ts"), "utf8")).toBe(
      "export const value = 2;\n",
    );
    removeMaterialized(tree);
    expect(existsSync(tree)).toBe(false);
  });

  it("reads the older ref too", () => {
    const repo = makeTwoCommitRepo();

    const tree = materializeRef(repo, "HEAD~1");

    expect(readFileSync(join(tree, "value.ts"), "utf8")).toBe(
      "export const value = 1;\n",
    );
  });
});

describe("scripts/fixture-repo.sh", () => {
  it("creates a two-commit repository from the fixture", () => {
    const destination = join(makeDirectory(), "fixture");

    const result = spawnSync("bash", [script, destination], {
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(git(destination, "rev-list", "--count", "HEAD").trim()).toBe("2");
    expect(git(destination, "log", "--format=%s", "HEAD~1").trim()).toBe("base");
    expect(git(destination, "log", "-1", "--format=%s", "HEAD").trim()).toBe("head");
    expect(existsSync(join(destination, "src/util.test.ts"))).toBe(true);
  });

  it("refuses a non-empty destination before touching it", () => {
    const destination = makeDirectory();
    writeFileSync(join(destination, "notes.txt"), "keep me\n");

    const result = spawnSync("bash", [script, destination], {
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("destination is not empty");
    expect(readFileSync(join(destination, "notes.txt"), "utf8")).toBe("keep me\n");
    expect(existsSync(join(destination, ".git"))).toBe(false);
  });
});
