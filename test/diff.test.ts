import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../src/diff.js";

const prDiff = readFileSync(
  new URL("../fixtures/basic/pr.diff", import.meta.url),
  "utf8",
);

describe("parseUnifiedDiff on the basic fixture PR", () => {
  it("reports each changed file with its status and line ranges", () => {
    const files = parseUnifiedDiff(prDiff);

    expect(
      files.map((file) => ({
        oldPath: file.oldPath,
        newPath: file.newPath,
        status: file.status,
        addedRanges: file.addedRanges,
        removedRanges: file.removedRanges,
      })),
    ).toEqual([
      {
        oldPath: "src/coupon.ts",
        newPath: "src/coupon.ts",
        status: "modified",
        addedRanges: [{ start: 9, end: 21 }],
        removedRanges: [],
      },
      {
        oldPath: "src/price.ts",
        newPath: "src/price.ts",
        status: "modified",
        addedRanges: [{ start: 13, end: 20 }],
        removedRanges: [],
      },
      {
        oldPath: null,
        newPath: "src/util.test.ts",
        status: "added",
        addedRanges: [{ start: 1, end: 8 }],
        removedRanges: [],
      },
      {
        oldPath: "src/util.ts",
        newPath: "src/util.ts",
        status: "modified",
        addedRanges: [{ start: 2, end: 4 }],
        removedRanges: [],
      },
    ]);
  });

  it("keeps per-hunk ranges consistent with the file ranges", () => {
    const files = parseUnifiedDiff(prDiff);
    const util = files.find((file) => file.newPath === "src/util.ts");

    expect(util?.hunks).toHaveLength(1);
    expect(util?.hunks[0]).toMatchObject({
      oldStart: 1,
      oldCount: 3,
      newStart: 1,
      newCount: 6,
      addedRanges: [{ start: 2, end: 4 }],
      removedRanges: [],
    });
  });
});

describe("parseUnifiedDiff edge cases", () => {
  it("tracks both sides of a rename", () => {
    const diff = [
      "diff --git a/src/old.ts b/src/new.ts",
      "similarity index 90%",
      "rename from src/old.ts",
      "rename to src/new.ts",
      "index 1111111..2222222 100644",
      "--- a/src/old.ts",
      "+++ b/src/new.ts",
      "@@ -1,3 +1,3 @@",
      " export function f(): number {",
      "-  return 1;",
      "+  return 2;",
      " }",
      "",
    ].join("\n");

    const [file] = parseUnifiedDiff(diff);

    expect(file).toMatchObject({
      oldPath: "src/old.ts",
      newPath: "src/new.ts",
      status: "renamed",
      addedRanges: [{ start: 2, end: 2 }],
      removedRanges: [{ start: 2, end: 2 }],
    });
  });

  it("marks a deleted file with only removed ranges", () => {
    const diff = [
      "diff --git a/src/gone.ts b/src/gone.ts",
      "deleted file mode 100644",
      "index 3333333..0000000",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-export const gone = 1;",
      "-export const alsoGone = 2;",
      "",
    ].join("\n");

    const [file] = parseUnifiedDiff(diff);

    expect(file).toMatchObject({
      oldPath: "src/gone.ts",
      newPath: null,
      status: "deleted",
      addedRanges: [],
      removedRanges: [{ start: 1, end: 2 }],
    });
  });

  it("ignores the no-newline-at-end-of-file marker", () => {
    const diff = [
      "diff --git a/src/nl.ts b/src/nl.ts",
      "index 4444444..5555555 100644",
      "--- a/src/nl.ts",
      "+++ b/src/nl.ts",
      "@@ -1,2 +1,2 @@",
      " const a = 1;",
      "-const b = 2;",
      "\\ No newline at end of file",
      "+const b = 3;",
      "\\ No newline at end of file",
      "",
    ].join("\n");

    const [file] = parseUnifiedDiff(diff);

    expect(file).toMatchObject({
      status: "modified",
      addedRanges: [{ start: 2, end: 2 }],
      removedRanges: [{ start: 2, end: 2 }],
    });
  });

  it("reports separate ranges for multiple hunks in one file", () => {
    const diff = [
      "diff --git a/src/two.ts b/src/two.ts",
      "index 6666666..7777777 100644",
      "--- a/src/two.ts",
      "+++ b/src/two.ts",
      "@@ -1,2 +1,3 @@",
      " line one",
      "+added near top",
      " line two",
      "@@ -10,2 +11,2 @@",
      "-old bottom",
      "+new bottom",
      " line end",
      "",
    ].join("\n");

    const [file] = parseUnifiedDiff(diff);

    expect(file?.addedRanges).toEqual([
      { start: 2, end: 2 },
      { start: 11, end: 11 },
    ]);
    expect(file?.removedRanges).toEqual([{ start: 10, end: 10 }]);
    expect(file?.hunks).toHaveLength(2);
  });
});
