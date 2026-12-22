/**
 * Unified-diff parsing.
 *
 * Turns `git diff` output into a list of changed files, each with the line
 * ranges it added (in the new file) and removed (in the old file). The ranges
 * are 1-based and inclusive, which is what later stages need to map changed
 * lines back onto source and to mutate the right function bodies.
 *
 * Handled: modified, added and deleted files, renames (with or without content
 * changes), multiple hunks per file and the `\ No newline at end of file`
 * marker. Binary diffs are reported as files without hunks.
 */

/** A contiguous, 1-based, inclusive range of lines. */
export interface LineRange {
  readonly start: number;
  readonly end: number;
}

/** How a file changed between the two sides of the diff. */
export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

/** One `@@ ... @@` block. */
export interface DiffHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  /** Ranges added inside this hunk, in new-file coordinates. */
  readonly addedRanges: readonly LineRange[];
  /** Ranges removed inside this hunk, in old-file coordinates. */
  readonly removedRanges: readonly LineRange[];
}

/** One file in the diff. */
export interface DiffFile {
  /** Path on the old side, or `null` for a file that did not exist. */
  readonly oldPath: string | null;
  /** Path on the new side, or `null` for a file that no longer exists. */
  readonly newPath: string | null;
  readonly status: DiffFileStatus;
  /** Added ranges across all hunks, in new-file coordinates. */
  readonly addedRanges: readonly LineRange[];
  /** Removed ranges across all hunks, in old-file coordinates. */
  readonly removedRanges: readonly LineRange[];
  readonly hunks: readonly DiffHunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const DIFF_HEADER = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/;
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

/** Accumulates line numbers into contiguous ranges. */
class RangeCollector {
  private readonly ranges: LineRange[] = [];

  add(line: number): void {
    const last = this.ranges[this.ranges.length - 1];
    if (last !== undefined && last.end + 1 === line) {
      this.ranges[this.ranges.length - 1] = { start: last.start, end: line };
    } else {
      this.ranges.push({ start: line, end: line });
    }
  }

  toArray(): LineRange[] {
    return this.ranges.map((range) => ({ start: range.start, end: range.end }));
  }
}

interface HunkState {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  oldLine: number;
  newLine: number;
  oldRemaining: number;
  newRemaining: number;
  readonly added: RangeCollector;
  readonly removed: RangeCollector;
}

interface FileState {
  oldPath: string | null;
  newPath: string | null;
  explicitStatus: DiffFileStatus | null;
  readonly hunks: DiffHunk[];
  readonly added: RangeCollector;
  readonly removed: RangeCollector;
}

function emptyFile(oldPath: string | null, newPath: string | null): FileState {
  return {
    oldPath,
    newPath,
    explicitStatus: null,
    hunks: [],
    added: new RangeCollector(),
    removed: new RangeCollector(),
  };
}

function stripPrefix(path: string, prefix: "a/" | "b/"): string | null {
  if (path === "/dev/null") {
    return null;
  }
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

function finishHunk(hunk: HunkState): DiffHunk {
  return {
    oldStart: hunk.oldStart,
    oldCount: hunk.oldCount,
    newStart: hunk.newStart,
    newCount: hunk.newCount,
    addedRanges: hunk.added.toArray(),
    removedRanges: hunk.removed.toArray(),
  };
}

function finishFile(file: FileState): DiffFile {
  const status: DiffFileStatus =
    file.explicitStatus ??
    (file.oldPath === null
      ? "added"
      : file.newPath === null
        ? "deleted"
        : file.oldPath !== file.newPath
          ? "renamed"
          : "modified");

  return {
    oldPath: file.oldPath,
    newPath: file.newPath,
    status,
    addedRanges: file.added.toArray(),
    removedRanges: file.removed.toArray(),
    hunks: file.hunks.map((hunk) => ({ ...hunk })),
  };
}

/**
 * Parses unified-diff text into the files it touches.
 *
 * Throws on a hunk header that cannot be parsed, since silently dropping a
 * hunk would hide changed lines from later stages.
 */
export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = text.split(/\r?\n/);
  let file: FileState | null = null;
  let hunk: HunkState | null = null;

  for (const line of lines) {
    if (line === NO_NEWLINE_MARKER) {
      continue;
    }

    if (hunk !== null && (hunk.oldRemaining > 0 || hunk.newRemaining > 0)) {
      const marker = line.charAt(0);
      if (marker === "+") {
        hunk.added.add(hunk.newLine);
        file?.added.add(hunk.newLine);
        hunk.newLine += 1;
        hunk.newRemaining -= 1;
      } else if (marker === "-") {
        hunk.removed.add(hunk.oldLine);
        file?.removed.add(hunk.oldLine);
        hunk.oldLine += 1;
        hunk.oldRemaining -= 1;
      } else {
        // Context line, including the bare empty line some tools emit.
        hunk.oldLine += 1;
        hunk.newLine += 1;
        hunk.oldRemaining -= 1;
        hunk.newRemaining -= 1;
      }
      if (hunk.oldRemaining <= 0 && hunk.newRemaining <= 0) {
        file?.hunks.push(finishHunk(hunk));
        hunk = null;
      }
      continue;
    }

    if (line.startsWith("diff --git ")) {
      const match = DIFF_HEADER.exec(line);
      if (match === null) {
        throw new Error(`Unparseable diff header: ${line}`);
      }
      const oldPath = stripPrefix(match[1] ?? "", "a/");
      const newPath = stripPrefix(match[2] ?? "", "b/");
      if (file !== null) {
        files.push(finishFile(file));
      }
      file = emptyFile(oldPath, newPath);
      hunk = null;
      continue;
    }

    if (file === null) {
      if (line.startsWith("--- ")) {
        file = emptyFile(stripPrefix(line.slice(4), "a/"), null);
      }
      continue;
    }

    if (line.startsWith("new file mode")) {
      file.explicitStatus = "added";
      file.oldPath = null;
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      file.explicitStatus = "deleted";
      file.newPath = null;
      continue;
    }
    if (line.startsWith("rename from ")) {
      file.explicitStatus = "renamed";
      file.oldPath = line.slice("rename from ".length);
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.explicitStatus = "renamed";
      file.newPath = line.slice("rename to ".length);
      continue;
    }
    if (line.startsWith("--- ")) {
      file.oldPath = stripPrefix(line.slice(4), "a/");
      continue;
    }
    if (line.startsWith("+++ ")) {
      file.newPath = stripPrefix(line.slice(4), "b/");
      continue;
    }
    if (line.startsWith("@@")) {
      const match = HUNK_HEADER.exec(line);
      if (match === null) {
        throw new Error(`Unparseable hunk header: ${line}`);
      }
      const oldStart = Number(match[1]);
      const oldCount = match[2] === undefined ? 1 : Number(match[2]);
      const newStart = Number(match[3]);
      const newCount = match[4] === undefined ? 1 : Number(match[4]);
      hunk = {
        oldStart,
        oldCount,
        newStart,
        newCount,
        oldLine: oldStart,
        newLine: newStart,
        oldRemaining: oldCount,
        newRemaining: newCount,
        added: new RangeCollector(),
        removed: new RangeCollector(),
      };
      if (oldCount === 0 && newCount === 0) {
        file.hunks.push(finishHunk(hunk));
        hunk = null;
      }
      continue;
    }
    // Metadata lines (`index`, `similarity index`, mode changes) need no work.
  }

  if (hunk !== null && file !== null) {
    file.hunks.push(finishHunk(hunk));
  }
  if (file !== null) {
    files.push(finishFile(file));
  }
  return files;
}
