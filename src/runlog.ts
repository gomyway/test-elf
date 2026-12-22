import { closeSync, fsyncSync, openSync, writeSync } from "node:fs";

/**
 * One-line log of the model work in a run.
 *
 * Every run produces one JSON line naming the model the responses reported (or
 * `mocked` when no response did), the prompt, completion, reasoning and total
 * tokens they used — including cut-off answers and failed attempts — how many functions the
 * diff mapped, how many tests were generated, how many passed on the head
 * tree, the mutation score and how many tests were dropped, plus per-test
 * `repair_attempts` and `repaired` records with their totals.
 */

/** One incremental run-log event, written as its own JSON line. */
export interface RunLogEvent {
  readonly event: string;
  readonly time: string;
  readonly [field: string]: unknown;
}

/**
 * Appends one JSON line per event to the run log, flushing as it happens.
 *
 * Every append is written and fsynced immediately, so a crash still leaves
 * every line written so far in the file. A broken or unwritable log path is
 * ignored: logging must never break the run.
 */
export class RunLogStream {
  private fd: number | null = null;

  constructor(readonly target: string) {}

  private descriptor(): number | null {
    if (this.fd === null) {
      try {
        this.fd = openSync(this.target, "a");
      } catch {
        return null;
      }
    }
    return this.fd;
  }

  /** Appends one line for `value` and flushes it to disk. */
  append(value: object): void {
    const fd = this.descriptor();
    if (fd === null) {
      return;
    }
    try {
      writeSync(fd, `${JSON.stringify(value)}\n`);
      fsyncSync(fd);
    } catch {
      // A broken log must never break the run.
    }
  }

  close(): void {
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        // Already closed or broken; nothing to do.
      }
      this.fd = null;
    }
  }
}

/** One mutant and whether a kept test caught it. */
interface VerdictLike {
  readonly state: string;
}

/** One provider attempt inside a generation call, as recorded in the run log. */
export interface RunLogAttempt {
  /** Model the provider reported for this attempt. */
  readonly model: string;
  readonly finish_reason: string | null;
  /** True when the attempt returned no answer text. */
  readonly empty?: boolean;
  /** Total tokens the provider reported for this attempt. */
  readonly tokens: number;
}

/** First Vitest output lines of a test that failed on the unchanged head. */
export interface RunLogBaselineFailure {
  readonly file: string;
  readonly output: string;
}

/** One mapped function that was not sent to the model, and why. */
export interface RunLogSkip {
  /** Function id of the mapped function. */
  readonly id: string;
  /** Why no model request was made: `tested` or `max-functions`. */
  readonly skip_reason: string;
}

/** One per-test repair outcome, as recorded in the run log. */
export interface RunLogTest {
  /** Function id of the generated test. */
  readonly id: string;
  /** 1 when a type-error repair pass ran for this test, else 0. */
  readonly repair_attempts: number;
  /** How many repair passes ran for this test (0, 1 or 2). */
  readonly repair_passes: number;
  /** True when the repaired test passed the TypeScript check. */
  readonly repaired: boolean;
  /** Set when the target Vitest config could not be loaded for this test. */
  readonly runner_config_error?: string | null;
}

/** What a run produces, structurally (kept free of module cycles). */
export interface RunLogSource {
  /** Models the provider reported in its responses, in first-seen order. */
  readonly models: readonly string[];
  readonly usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly reasoningTokens: number;
    readonly totalTokens: number;
  };
  readonly summary: {
    readonly generated: number;
    readonly passOnHead: number;
    readonly dropped: number;
    readonly mocked: boolean;
  };
  readonly mutantVerdicts: readonly VerdictLike[];
  /** Functions whose generation failed because the output was truncated. */
  readonly truncated: number;
  /** Functions skipped because their per-function time budget was spent. */
  readonly budgetSkips?: number;
  /** Baseline failures with the first lines of their Vitest output. */
  readonly baselineFailures?: readonly RunLogBaselineFailure[];
  /** Per-test repair outcomes, one entry per generated-test attempt. */
  readonly testRepairs: readonly RunLogTest[];
  /** Mapped functions that were not sent to the model, with their reasons. */
  readonly skipped?: readonly RunLogSkip[];
  /** A run-level failure recorded instead of generation, when one happened. */
  readonly failure?: string;
  /** Every provider attempt made by generation calls, in order. */
  readonly attempts?: readonly RunLogAttempt[];
  /** Retries inside generation calls (attempts beyond the first per call). */
  readonly retryCount?: number;
}

/** The per-run record. */
export interface RunLogEntry {
  readonly time: string;
  readonly model: string | null;
  readonly tokens: number;
  /** Prompt tokens the provider reported, including cut-off and failed calls. */
  readonly promptTokens: number;
  /**
   * Completion tokens the provider reported, including cut-off and failed
   * calls.
   */
  readonly completionTokens: number;
  /**
   * Reasoning tokens the provider reported, kept separate from the completion
   * tokens, including cut-off and failed calls.
   */
  readonly reasoningTokens: number;
  readonly functionsMapped: number;
  readonly testsGenerated: number;
  readonly passingOnHead: number;
  /** Killed mutants over evaluated mutants; null when nothing was mutated. */
  readonly mutationScore: number | null;
  readonly droppedTests: number;
  readonly truncated: number;
  /** Functions skipped because their per-function time budget was spent. */
  readonly budget_skips: number;
  /** Tests that failed on the unchanged head, with the first output lines. */
  readonly baseline_failures: readonly RunLogBaselineFailure[];
  /** Per-test repair records: `repair_attempts`, `repair_passes`, `repaired`. */
  readonly tests: readonly RunLogTest[];
  /** Mapped functions that were not sent to the model, with their reasons. */
  readonly skipped: readonly RunLogSkip[];
  /** A run-level failure recorded instead of generation, when one happened. */
  readonly failure?: string;
  /** Tests for which a type-error repair pass ran. */
  readonly repairAttempts: number;
  /** Total repair passes run across all tests (at most 2 per test). */
  readonly repairPasses: number;
  /** Tests whose repaired version passed the TypeScript check. */
  readonly repaired: number;
  /** First runner configuration error recorded for a test, or null. */
  readonly runner_config_error: string | null;
  /** Retries inside generation calls; all attempts count as one generation. */
  readonly retry_count: number;
  /** Provider attempts that stopped at the token budget (`finish_reason: length`). */
  readonly length_stops: number;
  /** Provider attempts that returned no answer text. */
  readonly empty_answers: number;
  /** Every provider attempt made by generation calls, in order. */
  readonly attempts: readonly RunLogAttempt[];
}

/** Killed mutants over all evaluated mutants, or null when none ran. */
export function mutationScore(
  verdicts: readonly VerdictLike[],
): number | null {
  if (verdicts.length === 0) {
    return null;
  }
  const killed = verdicts.filter((verdict) => verdict.state === "KILLED").length;
  return Math.round((killed / verdicts.length) * 1000) / 1000;
}

/** Builds the entry for one run. */
export function buildRunLogEntry(
  source: RunLogSource,
  functionsMapped: number,
): RunLogEntry {
  // The provider-reported id stands even when no test survived; "mocked" only
  // when a mocked run produced no response at all.
  const model =
    source.models[0] ?? (source.summary.mocked ? "mocked" : null);
  const tests = source.testRepairs.map((test) => ({
    id: test.id,
    repair_attempts: test.repair_attempts,
    repair_passes: test.repair_passes,
    repaired: test.repaired,
    runner_config_error: test.runner_config_error ?? null,
  }));
  const attempts = (source.attempts ?? []).map((attempt) => ({
    model: attempt.model,
    finish_reason: attempt.finish_reason,
    empty: attempt.empty ?? false,
    tokens: attempt.tokens,
  }));
  return {
    time: new Date().toISOString(),
    model,
    tokens: source.usage.totalTokens,
    promptTokens: source.usage.promptTokens,
    completionTokens: source.usage.completionTokens,
    reasoningTokens: source.usage.reasoningTokens,
    functionsMapped,
    testsGenerated: source.summary.generated,
    passingOnHead: source.summary.passOnHead,
    mutationScore: mutationScore(source.mutantVerdicts),
    droppedTests: source.summary.dropped,
    truncated: source.truncated,
    budget_skips: source.budgetSkips ?? 0,
    baseline_failures: (source.baselineFailures ?? []).map((failure) => ({
      file: failure.file,
      output: failure.output,
    })),
    skipped: (source.skipped ?? []).map((skip) => ({
      id: skip.id,
      skip_reason: skip.skip_reason,
    })),
    ...(source.failure === undefined ? {} : { failure: source.failure }),
    tests,
    repairAttempts: tests.reduce((sum, test) => sum + test.repair_attempts, 0),
    repairPasses: tests.reduce((sum, test) => sum + test.repair_passes, 0),
    repaired: tests.filter((test) => test.repaired).length,
    runner_config_error:
      tests.find((test) => test.runner_config_error !== null)
        ?.runner_config_error ?? null,
    retry_count: source.retryCount ?? 0,
    length_stops: attempts.filter(
      (attempt) => attempt.finish_reason === "length",
    ).length,
    empty_answers: attempts.filter((attempt) => attempt.empty).length,
    attempts,
  };
}

/** The single JSON line for a log file or output stream. */
export function runLogLine(entry: RunLogEntry): string {
  return JSON.stringify(entry);
}
