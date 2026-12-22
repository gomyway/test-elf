import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bwrapInvocation, sandboxEnv } from "../src/sandbox.js";

describe("bwrapInvocation", () => {
  it("unshares every namespace and clears the environment", () => {
    const args = bwrapInvocation("/work", "/usr/bin/node", ["cli.js"], [
      "/usr",
    ]);

    expect(args).toContain("--unshare-all");
    expect(args).toContain("--clearenv");
    expect(args).toContain("--new-session");
  });

  it("does not bind the whole host root", () => {
    const args = bwrapInvocation("/work", "/usr/bin/node", [], ["/usr"]);

    expect(args).not.toContain("/");
    expect(args).toEqual(
      expect.arrayContaining(["--ro-bind", "/usr", "/usr"]),
    );
  });

  it("makes the workspace the only writable tree", () => {
    const args = bwrapInvocation("/work", "/usr/bin/node", [], []);

    expect(args).toEqual(
      expect.arrayContaining(["--bind", "/work", "/work"]),
    );
    expect(args).toContain("--chdir");
    expect(args.filter((arg) => arg === "--bind")).toHaveLength(1);
  });

  it("supplies a loopback-only hosts file", () => {
    const args = bwrapInvocation("/work", "/usr/bin/node", [], []);

    expect(args).toEqual(
      expect.arrayContaining(["--ro-bind", expect.any(String), "/etc/hosts"]),
    );
    const hostsPath = args[args.indexOf("/etc/hosts") - 1] ?? "";
    expect(hostsPath.length).toBeGreaterThan(0);
  });

  it("sets a git identity through a bound global config, never env", () => {
    const args = bwrapInvocation("/work", "/usr/bin/node", [], []);

    expect(args).toEqual(
      expect.arrayContaining([
        "--setenv", "HOME", "/work",
        "--setenv", "TMPDIR", "/work",
        "--ro-bind", expect.any(String), "/etc/testgap-gitconfig",
        "--setenv", "GIT_CONFIG_GLOBAL", "/etc/testgap-gitconfig",
      ]),
    );
    // The identity never rides on GIT_AUTHOR or GIT_COMMITTER variables,
    // which would override a test's own identity.
    const names = args.filter((arg) =>
      arg.startsWith("GIT_AUTHOR_") || arg.startsWith("GIT_COMMITTER_"),
    );
    expect(names).toEqual([]);
  });

  it("passes the command after the sandbox setup", () => {
    const args = bwrapInvocation("/work", "/usr/bin/node", ["a.js"], []);

    expect(args.slice(-2)).toEqual(["/usr/bin/node", "a.js"]);
  });
});

describe("sandboxEnv", () => {
  it("carries no credentials or runner paths", () => {
    const env = sandboxEnv("/work");

    expect(Object.keys(env).sort()).toEqual([
      "CI",
      "GIT_CONFIG_GLOBAL",
      "HOME",
      "LANG",
      "PATH",
      "TMPDIR",
      "TZ",
    ]);
    expect(env["HOME"]).toBe("/work");
    expect(env["TMPDIR"]).toBe("/work");
    expect(env["GIT_CONFIG_GLOBAL"]).toContain("testgap-sandbox-gitconfig");
    expect(env["GIT_AUTHOR_NAME"]).toBeUndefined();
    expect(env["GIT_COMMITTER_NAME"]).toBeUndefined();
    expect(JSON.stringify(env)).not.toMatch(/TOKEN|KEY|GITHUB|INPUT_/);
  });

  it("gives the sandbox a default git identity a test's own identity beats", () => {
    const workspace = mkdtempSync(join(tmpdir(), "testgap-sandbox-git-"));
    const path = process.env["PATH"] ?? "/usr/bin:/bin";
    try {
      const env = sandboxEnv(workspace);
      // The default identity comes from the temporary global config file.
      // Run git in the neutral workspace, not this repository, so no
      // repo-local config competes with the sandbox's global config.
      const own = spawnSync("git", ["var", "GIT_AUTHOR_IDENT"], {
        cwd: workspace,
        env: { ...env, PATH: path },
        encoding: "utf8",
      });
      expect(own.status).toBe(0);
      expect(own.stdout).toContain("TestGap <testgap@localhost>");

      // A test's own environment wins over the config-file default: the
      // identity git would actually use is the test's, not TestGap's.
      const overridden = spawnSync("git", ["var", "GIT_AUTHOR_IDENT"], {
        cwd: workspace,
        env: {
          ...env,
          PATH: path,
          GIT_AUTHOR_NAME: "Own",
          GIT_AUTHOR_EMAIL: "own@localhost",
        },
        encoding: "utf8",
      });
      expect(overridden.status).toBe(0);
      expect(overridden.stdout).toContain("Own <own@localhost>");
      expect(overridden.stdout).not.toContain("testgap@localhost");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
