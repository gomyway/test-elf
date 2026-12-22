import { describe, expect, it } from "vitest";
import { clamp } from "./util.js";

describe("clamp", () => {
  it("keeps values inside the range", () => {
    expect(clamp(5, 0, 10)).toBe(5);
  });
});
