/**
 * Labelled list-price estimates.
 *
 * These are approximate public list prices, expressed in US dollars per one
 * million tokens. They are for budgeting and display only: the provider's own
 * invoice is authoritative. Models without an entry get no estimate rather than
 * a guess.
 */

import type { LlmUsage } from "./llm.js";

/** List price per million tokens for one model. */
export interface PricePerMillion {
  readonly inputUsd: number;
  readonly outputUsd: number;
}

/** The label that must accompany every estimate this module produces. */
export const PRICE_LABEL =
  "Approximate public list price, USD per 1M tokens; verify against the provider's pricing page.";

/** Approximate public list prices, keyed by model id. */
export const PRICE_TABLE: Readonly<Record<string, PricePerMillion>> = {
  // Anthropic list prices per million tokens (Test Elf addition).
  "claude-opus-5-6": { inputUsd: 4, outputUsd: 20 },
  "claude-sonnet-5-6": { inputUsd: 2, outputUsd: 10 },
  "claude-haiku-5-5": { inputUsd: 0.1, outputUsd: 0.5 },
  "accounts/fireworks/models/llama-v3p1-8b-instruct": {
    inputUsd: 0.2,
    outputUsd: 0.2,
  },
};

/** A cost estimate, always carrying its label. */
export interface CostEstimate {
  readonly usd: number | null;
  readonly price: PricePerMillion | null;
  readonly label: string;
}

/** Estimates the list-price cost of one completion. */
export function estimateCost(
  model: string,
  usage: LlmUsage,
): CostEstimate {
  const price = PRICE_TABLE[model];
  if (price === undefined) {
    return { usd: null, price: null, label: PRICE_LABEL };
  }
  const usd =
    (usage.promptTokens / 1_000_000) * price.inputUsd +
    (usage.completionTokens / 1_000_000) * price.outputUsd;
  return { usd, price, label: PRICE_LABEL };
}
