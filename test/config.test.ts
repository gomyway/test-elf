import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL,
  maxTokens,
  modelId,
} from "../src/config.js";

describe("modelId", () => {
  it("returns the default when TESTGAP_MODEL is unset", () => {
    const saved = process.env["TESTGAP_MODEL"];
    delete process.env["TESTGAP_MODEL"];
    try {
      expect(modelId()).toBe(DEFAULT_MODEL);
      expect(DEFAULT_MODEL).toBe("auto");
    } finally {
      if (saved !== undefined) {
        process.env["TESTGAP_MODEL"] = saved;
      }
    }
  });

  it("honours TESTGAP_MODEL", () => {
    const saved = process.env["TESTGAP_MODEL"];
    process.env["TESTGAP_MODEL"] = "accounts/fireworks/models/other";
    try {
      expect(modelId()).toBe("accounts/fireworks/models/other");
    } finally {
      if (saved === undefined) {
        delete process.env["TESTGAP_MODEL"];
      } else {
        process.env["TESTGAP_MODEL"] = saved;
      }
    }
  });
});

describe("maxTokens", () => {
  it("defaults above 4096", () => {
    const saved = process.env["TESTGAP_MAX_TOKENS"];
    delete process.env["TESTGAP_MAX_TOKENS"];
    try {
      expect(DEFAULT_MAX_TOKENS).toBeGreaterThan(4096);
      expect(maxTokens()).toBe(DEFAULT_MAX_TOKENS);
    } finally {
      if (saved !== undefined) {
        process.env["TESTGAP_MAX_TOKENS"] = saved;
      }
    }
  });

  it("honours TESTGAP_MAX_TOKENS", () => {
    const saved = process.env["TESTGAP_MAX_TOKENS"];
    process.env["TESTGAP_MAX_TOKENS"] = "8192";
    try {
      expect(maxTokens()).toBe(8192);
    } finally {
      if (saved === undefined) {
        delete process.env["TESTGAP_MAX_TOKENS"];
      } else {
        process.env["TESTGAP_MAX_TOKENS"] = saved;
      }
    }
  });
});
