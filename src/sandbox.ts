/**
 * Isolation for untrusted test execution.
 *
 * Generated tests and the analysed PR code are untrusted. They run only inside
 * bubblewrap with:
 *
 * - every namespace unshared (network, pid, ipc, uts, cgroup, user);
 * - the host filesystem mostly absent: only the runtime directories, the
 *   action's own trusted files and the tool's dependency directory are bound
 *   read-only;
 * - the disposable workspace as the only writable tree, with private `/tmp`,
 *   `/dev` and `/proc`;
 * - a cleared environment with no credentials.
 *
 * A private network namespace alone is not enough (it leaves the host
 * filesystem readable), so there is no weaker fallback: without bubblewrap the
 * caller must fail closed.
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Loopback-only hosts file, so local name resolution never needs DNS. */
const HOSTS_CONTENT = "127.0.0.1 localhost\n::1 localhost\n";

/**
 * Git identity for tests that create commits inside the sandbox, written to a
 * temporary global config file.
 *
 * It is deliberately a config file and never the GIT_AUTHOR_NAME,
 * GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME or GIT_COMMITTER_EMAIL environment
 * variables: environment beats configuration in git's
 * precedence, so injected variables would override a test's own identity
 * (its repository config, `git -c`, or its own environment). With only a
 * config-file default, the test's own identity always wins.
 */
const SANDBOX_GIT_CONFIG_CONTENT =
  "[user]\n\tname = TestGap\n\temail = testgap@localhost\n";

/** Writes (once) the sandbox git identity config and returns its path. */
function ensureGitConfigFile(): string {
  const path = join(tmpdir(), "testgap-sandbox-gitconfig");
  if (!existsSync(path)) {
    writeFileSync(path, SANDBOX_GIT_CONFIG_CONTENT, { mode: 0o644 });
  }
  return path;
}

/** Writes (once) the sandbox hosts file and returns its path. */
function ensureHostsFile(): string {
  const path = join(tmpdir(), "testgap-sandbox-hosts");
  if (!existsSync(path)) {
    writeFileSync(path, HOSTS_CONTENT, { mode: 0o644 });
  }
  return path;
}

/** An available isolation mechanism. */
export interface Sandbox {
  readonly description: string;
  /** Wraps `command args` so they run inside the sandbox. */
  build(
    workspace: string,
    command: string,
    args: readonly string[],
  ): { readonly command: string; readonly args: readonly string[] };
}

/** Runtime directories that a Node process may read. */
const RUNTIME_PATHS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/lib32",
  "/etc/ssl",
  "/etc/alternatives",
  "/etc/passwd",
  "/etc/group",
  "/etc/nsswitch.conf",
] as const;

/** Builds the bwrap argument list. Exported for tests. */
export function bwrapInvocation(
  workspace: string,
  command: string,
  args: readonly string[],
  readOnly: readonly string[],
  hostsFile: string = ensureHostsFile(),
): string[] {
  const invocation = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--clearenv",
  ];
  const seen = new Set<string>();
  for (const path of readOnly) {
    if (!existsSync(path) || seen.has(path)) {
      continue;
    }
    seen.add(path);
    invocation.push("--ro-bind", path, path);
  }
  // Loopback-only name resolution: Vite and Vitest connect to localhost.
  invocation.push("--dir", "/etc");
  invocation.push("--ro-bind", hostsFile, "/etc/hosts");
  invocation.push("--dev", "/dev", "--proc", "/proc");
  invocation.push("--bind", workspace, workspace, "--chdir", workspace);
  invocation.push("--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin");
  invocation.push("--setenv", "HOME", workspace);
  invocation.push("--setenv", "TMPDIR", workspace);
  invocation.push("--setenv", "LANG", "C.UTF-8");
  invocation.push("--setenv", "TZ", "UTC");
  // The git identity is a global config file bound read-only, never
  // GIT_AUTHOR or GIT_COMMITTER environment variables, so a test's own
  // identity keeps precedence over TestGap's default.
  invocation.push("--ro-bind", ensureGitConfigFile(), "/etc/testgap-gitconfig");
  invocation.push("--setenv", "GIT_CONFIG_GLOBAL", "/etc/testgap-gitconfig");
  invocation.push(command, ...args);
  return invocation;
}

function probe(readOnly: readonly string[]): boolean {
  const directory = mkdtempSync(join(tmpdir(), "testgap-probe-"));
  try {
    const result = spawnSync(
      "bwrap",
      bwrapInvocation(directory, "/usr/bin/true", [], readOnly),
      { timeout: 10_000, stdio: "ignore" },
    );
    return result.status === 0;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/**
 * Returns a bubblewrap sandbox if it works here, or null.
 *
 * `readOnly` lists extra directories the sandboxed process must be able to
 * read, such as the action package and its dependency directory.
 */
export function detectSandbox(
  readOnly: readonly string[] = [],
): Sandbox | null {
  const paths = [
    ...RUNTIME_PATHS,
    dirname(process.execPath),
    ...readOnly,
  ];
  if (!probe(paths)) {
    return null;
  }
  return {
    description:
      "bubblewrap: all namespaces unshared, read-only runtime, workspace-only writes",
    build(workspace, command, args) {
      return {
        command: "bwrap",
        args: bwrapInvocation(workspace, command, args, paths),
      };
    },
  };
}

/**
 * The environment given to untrusted code: no credentials, no runner paths,
 * no GitHub variables, no inherited tokens.
 */
export function sandboxEnv(workspace: string): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: workspace,
    TMPDIR: workspace,
    LANG: "C.UTF-8",
    TZ: "UTC",
    CI: "1",
    GIT_CONFIG_GLOBAL: ensureGitConfigFile(),
  };
}
