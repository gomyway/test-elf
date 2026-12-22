/**
 * Test Elf commands used by the OpenClaw skill (new in Test Elf).
 *
 *   test-elf list    --repo <owner/name>
 *   test-elf scan    --repo <owner/name> --pr <n>
 *   test-elf publish --run <run id> --sha256 <hash>
 *
 * `list` and `scan` only read: they use the public GitHub API (or the route in
 * TEST_ELF_GITHUB_API_URL) and anonymous `git fetch`, and never read a GitHub
 * credential. `scan` runs the ported TestGap engine on one pull request and
 * stores the verified tests under the run directory together with their
 * SHA-256. `publish` is the only command that writes to GitHub: it recomputes
 * the hash of the stored tests, stops when it differs from --sha256, and then
 * pushes the tests as one commit to the pull request branch, using the key or
 * token named in TEST_ELF_GITHUB_KEY_FILE or TEST_ELF_GITHUB_TOKEN_FILE.
 */

import { createHash } from "node:crypto";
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
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface PullInfo {
  readonly number: number;
  readonly title: string;
  readonly author: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly draft: boolean;
  readonly updatedAt: string;
  readonly body: string;
}

interface StoredTest {
  readonly path: string;
  readonly functionId: string;
  readonly code: string;
  readonly mutantsCaught: number;
  readonly mutantsTotal: number;
}

interface Manifest {
  readonly runId: string;
  readonly repo: string;
  readonly pr: number;
  readonly headRef: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly sha256: string | null;
  readonly tests: readonly StoredTest[];
  readonly dropped: readonly { functionId: string; reason: string }[];
  readonly skipped: readonly { id: string; reason: string }[];
  readonly model: string | null;
  readonly tokens: number;
  readonly costUsd: number | null;
  readonly startedAt: string;
  readonly finishedAt: string;
}

class ElfError extends Error {}

function workspace(): string {
  const configured = process.env["TEST_ELF_WORKSPACE"];
  const root =
    configured !== undefined && configured.length > 0
      ? configured
      : join(process.cwd(), ".test-elf");
  mkdirSync(root, { recursive: true });
  return root;
}

function apiBase(): string {
  const configured = process.env["TEST_ELF_GITHUB_API_URL"];
  return (configured !== undefined && configured.length > 0
    ? configured
    : "https://api.github.com"
  ).replace(/\/+$/, "");
}

function checkRepo(repo: string | undefined): string {
  if (repo === undefined || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new ElfError("--repo must be owner/name");
  }
  return repo;
}

async function githubGet(path: string): Promise<unknown> {
  const response = await fetch(`${apiBase()}${path}`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "test-elf",
    },
  });
  if (!response.ok) {
    throw new ElfError(`GitHub API ${path} answered HTTP ${response.status}`);
  }
  return response.json();
}

interface RawPull {
  number: number;
  title: string;
  user?: { login?: string };
  head: { ref: string; sha: string };
  base: { ref: string };
  draft?: boolean;
  updated_at: string;
  body?: string | null;
}

function toPull(raw: RawPull): PullInfo {
  return {
    number: raw.number,
    title: raw.title,
    author: raw.user?.login ?? "",
    headRef: raw.head.ref,
    headSha: raw.head.sha,
    baseRef: raw.base.ref,
    draft: raw.draft === true,
    updatedAt: raw.updated_at,
    body: (raw.body ?? "").slice(0, 500),
  };
}

function git(args: readonly string[], cwd?: string, env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: env ?? { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status !== 0) {
    throw new ElfError(`git ${args[0]} failed: ${(result.stderr ?? "").trim().slice(0, 400)}`);
  }
  return result.stdout.trim();
}

/** Lists the changed files of a pull request from git, with line counts. */
function changedFiles(dir: string, base: string, head: string): { path: string; added: number; removed: number }[] {
  const out = git(["diff", "--numstat", `${base}...${head}`], dir);
  return out
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [added, removed, path] = line.split("\t");
      return { path: path ?? "", added: Number(added) || 0, removed: Number(removed) || 0 };
    });
}

function repoDir(repo: string): string {
  const dir = join(workspace(), "repos", repo.replace("/", "__"));
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dirname(dir), { recursive: true });
    git(["clone", "--quiet", `https://github.com/${repo}.git`, dir]);
  }
  return dir;
}

function fetchPull(dir: string, pull: number, baseRef: string): { head: string; base: string } {
  git(
    [
      "fetch",
      "--quiet",
      "origin",
      `+refs/pull/${pull}/head:refs/remotes/pr/${pull}`,
      `+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
    ],
    dir,
  );
  const head = git(["rev-parse", `refs/remotes/pr/${pull}`], dir);
  const base = git(["merge-base", `refs/remotes/origin/${baseRef}`, head], dir);
  return { head, base };
}

/**
 * Open pull requests read from git alone, for when the API is unavailable
 * (anonymous calls share 60 an hour per address). GitHub keeps
 * refs/pull/N/merge only while a pull request is open and mergeable; the
 * title is the head commit subject and the branch is the one at the head sha.
 */
function pullsFromGit(repo: string, only?: number): PullInfo[] {
  const dir = repoDir(repo);
  const lines = git(["ls-remote", "origin", "refs/pull/*/head", "refs/pull/*/merge", "refs/heads/*"], dir)
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split("\t") as [string, string]);
  const heads = new Map<number, string>();
  const open = new Set<number>();
  const branches = new Map<string, string>();
  for (const [sha, ref] of lines) {
    const pull = /^refs\/pull\/(\d+)\/(head|merge)$/.exec(ref);
    if (pull !== null) {
      if (pull[2] === "head") heads.set(Number(pull[1]), sha);
      else open.add(Number(pull[1]));
    } else if (ref.startsWith("refs/heads/")) {
      branches.set(sha, ref.slice("refs/heads/".length));
    }
  }
  const result: PullInfo[] = [];
  for (const [number, sha] of [...heads].sort((a, b) => a[0] - b[0])) {
    if (only !== undefined ? number !== only : !open.has(number)) continue;
    git(["fetch", "--quiet", "origin", `+refs/pull/${number}/head:refs/remotes/pr/${number}`], dir);
    const [subject = "", author = "", date = ""] = git(["log", "-1", "--format=%s%x00%an%x00%cI", sha], dir).split("\0");
    result.push({
      number,
      title: subject,
      author,
      headRef: branches.get(sha) ?? "",
      headSha: sha,
      baseRef: "main",
      draft: false,
      updatedAt: date,
      body: "",
    });
  }
  return result;
}

async function openPulls(repo: string): Promise<{ source: string; pulls: PullInfo[] }> {
  try {
    const raw = (await githubGet(`/repos/${repo}/pulls?state=open&per_page=50`)) as RawPull[];
    return { source: "github-api", pulls: raw.map(toPull) };
  } catch (error) {
    process.stderr.write(`${(error as Error).message}; reading pull requests from git instead\n`);
    return { source: "git (title is the head commit subject)", pulls: pullsFromGit(repo) };
  }
}

async function onePull(repo: string, pull: number): Promise<PullInfo> {
  try {
    return toPull((await githubGet(`/repos/${repo}/pulls/${pull}`)) as RawPull);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}; reading the pull request from git instead\n`);
    const found = pullsFromGit(repo, pull)[0];
    if (found === undefined) throw new ElfError(`no pull request #${pull} in ${repo}`);
    return found;
  }
}

async function listCommand(repo: string): Promise<void> {
  const { source, pulls: open } = await openPulls(repo);
  const dir = repoDir(repo);
  const pulls = open.map((pull) => {
    let files: ReturnType<typeof changedFiles> = [];
    try {
      const refs = fetchPull(dir, pull.number, pull.baseRef);
      files = changedFiles(dir, refs.base, refs.head);
    } catch (error) {
      files = [];
      process.stderr.write(`could not diff #${pull.number}: ${(error as Error).message}\n`);
    }
    return { ...pull, files };
  });
  process.stdout.write(`${JSON.stringify({ repo, source, open: pulls.length, pulls }, null, 2)}\n`);
}

/** SHA-256 over the exact published paths and contents, in path order. */
export function testsHash(tests: readonly { path: string; code: string }[]): string {
  const canonical = [...tests]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((test) => ({ path: test.path, code: test.code }));
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Where a verified test is placed in the pull request. */
export function publishedPath(testFile: string): string {
  const name = basename(testFile).replace(/\.testgap\.test\.ts$/, ".elf.test.ts");
  return `test/${name}`;
}

/**
 * Environment for the engine. TEST_ELF_SANDBOX picks how pull request code is
 * isolated:
 *   - `bwrap` (default): the engine runs every test inside bubblewrap and
 *     stops when bubblewrap does not work. There is no silent fallback.
 *   - `openshell`: the whole scan already runs in a dedicated, per-run
 *     OpenShell sandbox (marked by TEST_ELF_OPENSHELL_RUN_SANDBOX=1) that holds
 *     no GitHub credential and no gateway state; bubblewrap cannot nest there,
 *     so the engine runs tests without it. Refused when the marker is missing
 *     or a GitHub credential setting is visible.
 */
export function engineEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const mode = env["TEST_ELF_SANDBOX"] ?? "bwrap";
  const clean: NodeJS.ProcessEnv = { ...env };
  delete clean["TESTGAP_ALLOW_UNSANDBOXED_TESTS"];
  if (mode === "bwrap") {
    return clean;
  }
  if (mode === "openshell") {
    if (env["TEST_ELF_OPENSHELL_RUN_SANDBOX"] !== "1") {
      throw new ElfError("TEST_ELF_SANDBOX=openshell needs a per-run OpenShell sandbox (TEST_ELF_OPENSHELL_RUN_SANDBOX=1)");
    }
    if (env["TEST_ELF_GITHUB_KEY_FILE"] || env["TEST_ELF_GITHUB_TOKEN_FILE"]) {
      throw new ElfError("TEST_ELF_SANDBOX=openshell refuses to run pull request code where a GitHub credential is configured");
    }
    return { ...clean, TESTGAP_ALLOW_UNSANDBOXED_TESTS: "1" };
  }
  throw new ElfError(`unknown TEST_ELF_SANDBOX value: ${mode} (use bwrap or openshell)`);
}

function runIdFor(pull: number, head: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `${stamp}-pr${pull}-${head.slice(0, 7)}`;
}

async function scanCommand(repo: string, pull: number): Promise<void> {
  const startedAt = new Date().toISOString();
  const info = await onePull(repo, pull);
  const dir = repoDir(repo);
  const refs = fetchPull(dir, pull, info.baseRef);
  const runId = runIdFor(pull, refs.head);
  const runDir = join(workspace(), "runs", runId);
  mkdirSync(runDir, { recursive: true });
  const cli = join(dirname(fileURLToPath(import.meta.url)), "cli.js");
  const engineEnv = engineEnvironment();
  const reportPath = join(runDir, "report.json");
  const engine = spawnSync(
    process.execPath,
    [cli, "run", "--root", dir, "--base", refs.base, "--head", refs.head, "--format", "json", "--out", reportPath],
    { encoding: "utf8", env: engineEnv, maxBuffer: 64 * 1024 * 1024 },
  );
  writeFileSync(join(runDir, "engine.log"), `${engine.stdout ?? ""}\n${engine.stderr ?? ""}`);
  if (!existsSync(reportPath)) {
    throw new ElfError(
      `engine stopped (exit ${engine.status ?? "signal"}): ${(engine.stderr ?? "").trim().split("\n").slice(-3).join(" | ")}`,
    );
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
    verifiedTests: { functionId: string; testFile: string; code: string; caught: unknown[]; mutantsTotal: number }[];
    droppedTests: { functionId: string; reason: string }[];
    models: string[];
    usage: { totalTokens: number };
    costUsd: number | null;
    runLog: { skipped?: { id: string; skip_reason: string }[] };
    failure?: string | null;
  };
  if (typeof report.failure === "string" && report.failure.length > 0) {
    throw new ElfError(`engine failed on #${pull}: ${report.failure} (log: ${join(runDir, "engine.log")})`);
  }
  const tests: StoredTest[] = report.verifiedTests.map((test) => ({
    path: publishedPath(test.testFile),
    functionId: test.functionId,
    code: test.code,
    mutantsCaught: test.caught.length,
    mutantsTotal: test.mutantsTotal,
  }));
  for (const test of tests) {
    const target = join(runDir, "tests", test.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, test.code);
  }
  const manifest: Manifest = {
    runId,
    repo,
    pr: pull,
    headRef: info.headRef,
    headSha: refs.head,
    baseSha: refs.base,
    sha256: tests.length > 0 ? testsHash(tests) : null,
    tests,
    dropped: report.droppedTests.map((d) => ({ functionId: d.functionId, reason: d.reason })),
    skipped: (report.runLog.skipped ?? []).map((s) => ({ id: s.id, reason: s.skip_reason })),
    model: report.models[0] ?? null,
    tokens: report.usage.totalTokens,
    costUsd: report.costUsd,
    startedAt,
    finishedAt: new Date().toISOString(),
  };
  writeFileSync(join(runDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const summary = {
    runId,
    repo,
    pr: pull,
    title: info.title,
    headSha: refs.head,
    sha256: manifest.sha256,
    verified: tests.map((t) => ({
      path: t.path,
      functionId: t.functionId,
      mutantsCaught: `${t.mutantsCaught}/${t.mutantsTotal}`,
    })),
    dropped: manifest.dropped,
    skipped: manifest.skipped,
    model: manifest.model,
    tokens: manifest.tokens,
    costUsd: manifest.costUsd,
    publishCommand:
      manifest.sha256 === null
        ? null
        : `test-elf publish --run ${runId} --sha256 ${manifest.sha256}`,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

function credentialEnv(scratch: string): { env: NodeJS.ProcessEnv; remote: (repo: string) => string } {
  const keyFile = process.env["TEST_ELF_GITHUB_KEY_FILE"];
  const tokenFile = process.env["TEST_ELF_GITHUB_TOKEN_FILE"];
  const base: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: scratch,
    GIT_TERMINAL_PROMPT: "0",
  };
  if (keyFile !== undefined && keyFile.length > 0) {
    const knownHosts = join(scratch, "known_hosts");
    return {
      env: {
        ...base,
        GIT_SSH_COMMAND: `ssh -i ${keyFile} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${knownHosts}`,
      },
      remote: (repo) => `git@github.com:${repo}.git`,
    };
  }
  if (tokenFile !== undefined && tokenFile.length > 0) {
    const token = readFileSync(tokenFile, "utf8").trim();
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    return {
      env: {
        ...base,
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
      },
      remote: (repo) => `https://github.com/${repo}.git`,
    };
  }
  throw new ElfError("set TEST_ELF_GITHUB_KEY_FILE or TEST_ELF_GITHUB_TOKEN_FILE for publish");
}

function publishCommand(runId: string, expected: string): void {
  if (!/^[A-Za-z0-9-]+$/.test(runId)) {
    throw new ElfError("bad run id");
  }
  const runDir = join(workspace(), "runs", runId);
  const manifestPath = join(runDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new ElfError(`no run ${runId}`);
  }
  if (existsSync(join(runDir, "published.json"))) {
    throw new ElfError(`run ${runId} was already published`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  // Hash the files on disk, not the manifest copy, so an edit after the scan stops the publish.
  const onDisk = manifest.tests.map((test) => ({
    path: test.path,
    code: readFileSync(join(runDir, "tests", test.path), "utf8"),
  }));
  const actual = testsHash(onDisk);
  if (onDisk.length === 0 || actual !== expected || actual !== manifest.sha256) {
    throw new ElfError(`hash mismatch: approved ${expected}, stored tests hash to ${actual}; nothing published`);
  }
  const scratch = mkdtempSync(join(tmpdir(), "test-elf-publish-"));
  try {
    const { env, remote } = credentialEnv(scratch);
    const checkout = join(scratch, "repo");
    git(["clone", "--quiet", "--depth", "1", "--branch", manifest.headRef, remote(manifest.repo), checkout], undefined, env);
    const head = git(["rev-parse", "HEAD"], checkout, env);
    if (head !== manifest.headSha) {
      throw new ElfError(`pull request moved: scanned ${manifest.headSha.slice(0, 7)}, branch is now ${head.slice(0, 7)}; nothing published`);
    }
    for (const test of onDisk) {
      const target = join(checkout, test.path);
      if (existsSync(target)) {
        throw new ElfError(`${test.path} already exists on the branch; nothing published`);
      }
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, test.code);
    }
    const name = process.env["TEST_ELF_GIT_NAME"] ?? "Test Elf";
    const email = process.env["TEST_ELF_GIT_EMAIL"] ?? "test-elf@users.noreply.github.com";
    git(["add", ...onDisk.map((t) => t.path)], checkout, env);
    git(
      [
        "-c", `user.name=${name}`, "-c", `user.email=${email}`,
        "commit", "--quiet", "-m",
        `Add tests drafted by Test Elf\n\nRun ${runId}, sha256 ${actual}.\nEach test passes on this pull request and fails on a deliberately broken copy of the function it covers.`,
      ],
      checkout,
      env,
    );
    const commit = git(["rev-parse", "HEAD"], checkout, env);
    git(["push", "--quiet", "origin", `HEAD:refs/heads/${manifest.headRef}`], checkout, env);
    const record = {
      runId,
      sha256: actual,
      repo: manifest.repo,
      pr: manifest.pr,
      branch: manifest.headRef,
      commit,
      files: onDisk.map((t) => t.path),
      publishedAt: new Date().toISOString(),
    };
    writeFileSync(join(runDir, "published.json"), `${JSON.stringify(record, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function option(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === "list") {
      await listCommand(checkRepo(option(rest, "--repo")));
    } else if (command === "scan") {
      const pull = Number(option(rest, "--pr"));
      if (!Number.isInteger(pull) || pull < 1) throw new ElfError("--pr must be a pull request number");
      await scanCommand(checkRepo(option(rest, "--repo")), pull);
    } else if (command === "publish") {
      const runId = option(rest, "--run");
      const hash = option(rest, "--sha256");
      if (runId === undefined || hash === undefined) throw new ElfError("usage: test-elf publish --run <id> --sha256 <hash>");
      publishCommand(runId, hash);
    } else {
      process.stderr.write("usage: test-elf list|scan|publish ... (or test-elf run ... for the engine)\n");
      return 2;
    }
    return 0;
  } catch (error) {
    process.stderr.write(`test-elf: ${(error as Error).message}\n`);
    return 1;
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
