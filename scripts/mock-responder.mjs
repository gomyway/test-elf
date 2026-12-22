// Offline stand-in for the model: builds a minimal placeholder test from the
// generation prompt. Used by demos and local exercises; it makes no network
// request and reads no credential.
export default function respond(prompt) {
  const name = /Function under test: `([^`]+)`/.exec(prompt)?.[1] ?? "subject";
  const specifier =
    /Import the function from "([^"]+)"/.exec(prompt)?.[1] ?? "./module.js";
  return [
    'import { describe, expect, it } from "vitest";',
    `import { ${name} } from "${specifier}";`,
    "",
    `describe("${name}", () => {`,
    '  it("is callable", () => {',
    `    expect(typeof ${name}).toBe("function");`,
    "  });",
    "});",
    "",
  ].join("\n");
}
