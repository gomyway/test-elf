import { describe, expect, it } from "vitest";


describe("publish hash", () => {
  it("is independent of order and changes with any byte", async () => {
    process.argv = ["node", "elf", "--noop"];
    const { testsHash, publishedPath } = await import("../src/elf.js");
    const a = { path: "test/a.elf.test.ts", code: "x" };
    const b = { path: "test/b.elf.test.ts", code: "y" };
    expect(testsHash([a, b])).toBe(testsHash([b, a]));
    expect(testsHash([a, b])).not.toBe(testsHash([a, { ...b, code: "y " }]));
    expect(publishedPath(".testgap/splitEvenly.testgap.test.ts")).toBe("test/splitEvenly.elf.test.ts");
  });
});
