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

  it("keeps bwrap by default and guards the openshell mode", async () => {
    const { engineEnvironment } = await import("../src/elf.js");
    expect(engineEnvironment({ TESTGAP_ALLOW_UNSANDBOXED_TESTS: "1" })["TESTGAP_ALLOW_UNSANDBOXED_TESTS"]).toBeUndefined();
    expect(() => engineEnvironment({ TEST_ELF_SANDBOX: "openshell" })).toThrow(/per-run/);
    expect(() =>
      engineEnvironment({ TEST_ELF_SANDBOX: "openshell", TEST_ELF_OPENSHELL_RUN_SANDBOX: "1", TEST_ELF_GITHUB_KEY_FILE: "/k" }),
    ).toThrow(/credential/);
    expect(
      engineEnvironment({ TEST_ELF_SANDBOX: "openshell", TEST_ELF_OPENSHELL_RUN_SANDBOX: "1" })["TESTGAP_ALLOW_UNSANDBOXED_TESTS"],
    ).toBe("1");
    expect(() => engineEnvironment({ TEST_ELF_SANDBOX: "none" })).toThrow(/unknown/);
  });
});
