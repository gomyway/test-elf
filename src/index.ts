/**
 * TestGap entry point.
 *
 * The pipeline that finds changed-but-untested functions, generates Vitest
 * tests and keeps only mutation-verified ones is built up in later work items.
 * For now this module exposes the small pieces the CLI will build on.
 */

/** Result of comparing a function's identifier against a set of test sources. */
export interface GapCandidate {
  /** Fully qualified name, e.g. `src/math.ts:add`. */
  readonly name: string;
  /** Whether any test source mentions the function's name. */
  readonly referenced: boolean;
}

/**
 * Returns the candidates that no test source references.
 *
 * Matching is deliberately naive: a function is considered referenced when its
 * bare name appears in at least one test source. Later work replaces this with
 * symbol-level analysis.
 */
export function findUntested(
  functions: readonly string[],
  testSources: readonly string[],
): GapCandidate[] {
  return functions.map((name) => ({
    name,
    referenced: testSources.some((source) => source.includes(name)),
  })).filter((candidate) => !candidate.referenced);
}

/** Human-readable one-line summary of a gap report. */
export function summarize(candidates: readonly GapCandidate[]): string {
  if (candidates.length === 0) {
    return "No untested changed functions found.";
  }
  const names = candidates.map((candidate) => candidate.name).join(", ");
  return `${candidates.length} untested changed function(s): ${names}`;
}
