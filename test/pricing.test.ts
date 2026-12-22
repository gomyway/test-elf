import { describe, expect, it } from "vitest";
import { estimateCost, PRICE_LABEL, PRICE_TABLE } from "../src/pricing.js";

describe("estimateCost", () => {
  it("estimates list price for a known model", () => {
    const model = "accounts/fireworks/models/llama-v3p1-8b-instruct";
    const price = PRICE_TABLE[model];
    expect(price).toBeDefined();

    const estimate = estimateCost(model, {
      promptTokens: 500_000,
      completionTokens: 500_000,
      totalTokens: 1_000_000,
    });

    expect(estimate.price).toEqual(price);
    expect(estimate.usd).toBeCloseTo(
      ((price?.inputUsd ?? 0) + (price?.outputUsd ?? 0)) / 2,
      10,
    );
    expect(estimate.label).toBe(PRICE_LABEL);
  });

  it("returns no estimate for an unknown model rather than guessing", () => {
    const estimate = estimateCost("accounts/fireworks/models/unknown", {
      promptTokens: 1_000,
      completionTokens: 1_000,
      totalTokens: 2_000,
    });

    expect(estimate.usd).toBeNull();
    expect(estimate.price).toBeNull();
    expect(estimate.label).toBe(PRICE_LABEL);
  });

  it("labels every price entry as approximate list price", () => {
    expect(PRICE_LABEL.toLowerCase()).toContain("approximate");
    expect(PRICE_LABEL.toLowerCase()).toContain("list price");
  });
});
