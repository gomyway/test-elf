import { describe, expect, it } from "vitest";
import { findUntested, summarize } from "../src/index.js";

describe("findUntested", () => {
  it("flags changed functions that no test mentions", () => {
    const candidates = findUntested(["add", "subtract"], [
      "import { add } from './math.js';\ntest('add', () => { add(1, 2); });",
    ]);

    expect(candidates).toEqual([{ name: "subtract", referenced: false }]);
    expect(summarize(candidates)).toBe(
      "1 untested changed function(s): subtract",
    );
  });
});
