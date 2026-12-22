/**
 * Markdown and JSON reports.
 *
 * A report opens with a stable HTML marker so downstream tools can recognise
 * it, then a `TestGap` heading, a summary line, one collapsible `<details>`
 * block per verified test (its source and the mutants it caught, each with a
 * source `file:line`), the dropped tests with reasons, and a footer with the
 * model(s) the provider actually returned, token usage (including repair
 * attempts), the repair counts, the estimated cost, duration and version.
 *
 * Counts match the command line: a test that failed on the unchanged head is a
 * failed baseline, not a drop, and a drop is a test that passed on head but
 * caught no mutant.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmUsage } from "./llm.js";
import { estimateCost, PRICE_LABEL } from "./pricing.js";
import type {
  RunLogAttempt,
  RunLogBaselineFailure,
  RunLogEntry,
  RunLogSkip,
  RunLogTest,
} from "./runlog.js";
import { buildRunLogEntry } from "./runlog.js";

/** Value inside the HTML comment marker on the first line. */
export const REPORT_MARKER = "testgap";

const TOOL_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Counts shown in the summary line. */
export interface ReportSummary {
  readonly generated: number;
  readonly passOnHead: number;
  readonly verified: number;
  readonly dropped: number;
  readonly failedBaseline: number;
  /** Tests for which a type-error repair pass ran. */
  readonly repairAttempts: number;
  /** Total repair passes run across all tests (at most 2 per test). */
  readonly repairPasses: number;
  /** Tests whose repaired version passed the TypeScript check. */
  readonly repaired: number;
  readonly mocked: boolean;
}

/** A mutant a kept test failed on. */
export interface CaughtMutant {
  readonly id: string;
  readonly description: string;
  /** 1-based line in the source module. */
  readonly line: number;
}

/** One kept test, with the mutants it caught. */
export interface VerifiedTest {
  readonly functionId: string;
  /** Source module the function lives in. */
  readonly file: string;
  readonly testFile: string;
  readonly code: string;
  readonly caught: readonly CaughtMutant[];
  readonly mutantsTotal: number;
}

/** One test that was not kept, and why. */
export interface DroppedTest {
  readonly functionId: string;
  readonly testFile: string;
  readonly reason: string;
}

/** One test case that ran on the head tree. */
export interface HeadResult {
  readonly file: string;
  readonly name: string;
  readonly status: string;
  readonly durationMs: number;
}

/** One mutant and whether a kept test caught it. */
export interface MutantVerdict {
  readonly mutantId: string;
  readonly description: string;
  readonly state: "KILLED" | "SURVIVED" | "ERROR";
  readonly line: number;
}

/** Everything a report renders. */
export interface ReportData {
  readonly summary: ReportSummary;
  readonly verifiedTests: readonly VerifiedTest[];
  readonly droppedTests: readonly DroppedTest[];
  readonly headResults: readonly HeadResult[];
  readonly mutantVerdicts: readonly MutantVerdict[];
  /** Models the provider reported, in first-seen order. */
  readonly models: readonly string[];
  readonly usage: LlmUsage;
  readonly costUsd: number | null;
  readonly costLabel: string;
  readonly durationMs: number;
  readonly version: string;
  readonly runLog: RunLogEntry;
  /** A run-level failure recorded instead of generation, when one happened. */
  readonly failure?: string;
}

/** Raw facts the CLI collects while running. */
export interface ReportFacts {
  readonly generated: number;
  readonly passOnHead: number;
  readonly functionsMapped: number;
  readonly verifiedTests: readonly VerifiedTest[];
  /** Tests that passed on head but caught no mutant. */
  readonly dropped: number;
  /** Tests that failed on the unchanged head. */
  readonly failedBaseline: number;
  /** Every non-kept test, with its reason. */
  readonly droppedTests: readonly DroppedTest[];
  readonly mocked: boolean;
  readonly models: readonly string[];
  /** Model ids the provider reported in its responses, in first-seen order. */
  readonly providerModels: readonly string[];
  /** Functions whose generation failed because the output was truncated. */
  readonly truncated: number;
  /** Functions skipped because their per-function time budget was spent. */
  readonly budgetSkips?: number;
  /** Baseline failures with the first lines of their Vitest output. */
  readonly baselineFailures?: readonly RunLogBaselineFailure[];
  /** Token usage per model actually reported by the provider. */
  readonly usageByModel: Readonly<Record<string, LlmUsage>>;
  /** Per-test repair outcomes from generation, one entry per attempted test. */
  readonly testRepairs: readonly RunLogTest[];
  /** Mapped functions that were not sent to the model, with their reasons. */
  readonly skipped?: readonly RunLogSkip[];
  /** A run-level failure recorded instead of generation, when one happened. */
  readonly failure?: string;
  /** Every provider attempt made by generation calls, in order. */
  readonly generationAttempts?: readonly RunLogAttempt[];
  /** Retries inside generation calls; all attempts count as one generation. */
  readonly retryCount?: number;
  readonly usage: LlmUsage;
  readonly durationMs: number;
  readonly headResults: readonly HeadResult[];
  readonly mutantVerdicts: readonly MutantVerdict[];
}

/** Output format of a report. */
export type ReportFormat = "md" | "json";

function packageVersion(): string {
  try {
    const parsed = JSON.parse(
      readFileSync(join(TOOL_ROOT, "package.json"), "utf8"),
    ) as { version?: string };
    return parsed.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function totalCost(
  usageByModel: Readonly<Record<string, LlmUsage>>,
): number | null {
  const entries = Object.entries(usageByModel);
  if (entries.length === 0) {
    return null;
  }
  let total = 0;
  for (const [model, usage] of entries) {
    const estimate = estimateCost(model, usage);
    if (estimate.usd === null) {
      return null;
    }
    total += estimate.usd;
  }
  return total;
}

/** Fills in the cost estimate and version for a report. */
export function buildReportData(facts: ReportFacts): ReportData {
  const repairAttempts = facts.testRepairs.reduce(
    (sum, test) => sum + test.repair_attempts,
    0,
  );
  const repairPasses = facts.testRepairs.reduce(
    (sum, test) => sum + test.repair_passes,
    0,
  );
  const repaired = facts.testRepairs.filter((test) => test.repaired).length;
  return {
    summary: {
      generated: facts.generated,
      passOnHead: facts.passOnHead,
      verified: facts.verifiedTests.length,
      dropped: facts.dropped,
      failedBaseline: facts.failedBaseline,
      repairAttempts,
      repairPasses,
      repaired,
      mocked: facts.mocked,
    },
    verifiedTests: facts.verifiedTests,
    droppedTests: facts.droppedTests,
    headResults: facts.headResults,
    mutantVerdicts: facts.mutantVerdicts,
    models: facts.models,
    usage: facts.usage,
    costUsd: totalCost(facts.usageByModel),
    costLabel: PRICE_LABEL,
    durationMs: facts.durationMs,
    version: packageVersion(),
    ...(facts.failure === undefined ? {} : { failure: facts.failure }),
    runLog: buildRunLogEntry(
      {
        models: facts.providerModels,
        usage: facts.usage,
        summary: {
          generated: facts.generated,
          passOnHead: facts.passOnHead,
          dropped: facts.dropped,
          mocked: facts.mocked,
        },
        mutantVerdicts: facts.mutantVerdicts,
        truncated: facts.truncated,
        ...(facts.budgetSkips === undefined
          ? {}
          : { budgetSkips: facts.budgetSkips }),
        ...(facts.baselineFailures === undefined
          ? {}
          : { baselineFailures: facts.baselineFailures }),
        testRepairs: facts.testRepairs,
        ...(facts.skipped === undefined ? {} : { skipped: facts.skipped }),
        ...(facts.failure === undefined ? {} : { failure: facts.failure }),
        ...(facts.generationAttempts === undefined
          ? {}
          : { attempts: facts.generationAttempts }),
        ...(facts.retryCount === undefined
          ? {}
          : { retryCount: facts.retryCount }),
      },
      facts.functionsMapped,
    ),
  };
}

/** One-line summary, identical to the command line's human output. */
export function summaryLine(summary: ReportSummary): string {
  const parts = [
    `${summary.generated} generated`,
    `${summary.passOnHead} pass on head`,
    `${summary.verified} verified`,
    `${summary.dropped} dropped`,
  ];
  if (summary.failedBaseline > 0) {
    parts.push(`${summary.failedBaseline} failed baseline`);
  }
  if (summary.repairAttempts > 0) {
    parts.push(`${summary.repairAttempts} repair attempted`);
    parts.push(
      `${summary.repairPasses} repair pass${summary.repairPasses === 1 ? "" : "es"}`,
    );
    parts.push(`${summary.repaired} repaired`);
  }
  const line = parts.join(", ");
  return summary.mocked ? `${line} (mocked)` : line;
}

function codeFence(code: string): string {
  return code.includes("```") ? "````" : "```";
}

function costLine(data: ReportData): string {
  const amount =
    data.costUsd === null ? "not estimated" : `$${data.costUsd.toFixed(6)}`;
  return `- estimated cost: ${amount} (${data.costLabel})`;
}

/** Renders the Markdown report. */
export function renderMarkdown(data: ReportData): string {
  const lines: string[] = [];
  lines.push(`<!-- ${REPORT_MARKER} -->`);
  lines.push("");
  lines.push("### TestGap");
  lines.push("");
  lines.push(summaryLine(data.summary));
  lines.push("");

  for (const test of data.verifiedTests) {
    lines.push("<details>");
    lines.push(
      `<summary><code>${test.functionId}</code> — kept <code>${test.testFile}</code></summary>`,
    );
    lines.push("");
    lines.push(
      `Caught ${test.caught.length} of ${test.mutantsTotal} mutants:`,
    );
    lines.push("");
    for (const mutant of test.caught) {
      lines.push(
        `- \`${mutant.id}\` (${mutant.description}) at ${test.file}:${mutant.line}`,
      );
    }
    lines.push("");
    const fence = codeFence(test.code);
    lines.push(`${fence}ts`);
    lines.push(test.code.replace(/\n$/, ""));
    lines.push(fence);
    lines.push("");
    lines.push("</details>");
    lines.push("");
  }
  if (data.verifiedTests.length === 0) {
    lines.push("No verified tests.");
    lines.push("");
  }

  lines.push("## Dropped tests");
  lines.push("");
  if (data.droppedTests.length === 0) {
    lines.push("Nothing was dropped.");
    lines.push("");
  }
  for (const dropped of data.droppedTests) {
    const where =
      dropped.testFile.length > 0 ? `\`${dropped.testFile}\`` : "no file";
    lines.push(`- ${where} (\`${dropped.functionId}\`): ${dropped.reason}`);
  }
  lines.push("");

  lines.push("## Run details");
  lines.push("");
  const models =
    data.models.length > 0
      ? data.models.map((model) => `\`${model}\``).join(", ")
      : "none";
  if (data.failure !== undefined) {
    lines.push(`- failure: ${data.failure}`);
  }
  lines.push(`- Model reported by the provider: ${models}`);
  lines.push(`- tokens: ${data.usage.totalTokens}`);
  if (data.runLog.length_stops > 0) {
    lines.push(`- length stops: ${data.runLog.length_stops}`);
  }
  if (data.runLog.empty_answers > 0) {
    lines.push(`- empty answers: ${data.runLog.empty_answers}`);
  }
  if (data.runLog.budget_skips > 0) {
    lines.push(`- budget skips: ${data.runLog.budget_skips}`);
  }
  if (data.summary.repairAttempts > 0) {
    lines.push(`- repair attempts: ${data.summary.repairAttempts}`);
    lines.push(`- repair passes: ${data.summary.repairPasses}`);
    lines.push(`- repaired: ${data.summary.repaired}`);
  }
  lines.push(costLine(data));
  lines.push(`- duration: ${data.durationMs} ms`);
  lines.push(`- version: ${data.version}`);
  lines.push("");
  return lines.join("\n");
}

/** Renders the JSON report. */
export function renderJson(data: ReportData): string {
  return `${JSON.stringify(
    {
      marker: REPORT_MARKER,
      summary: data.summary,
      verifiedTests: data.verifiedTests,
      droppedTests: data.droppedTests,
      headResults: data.headResults,
      mutantVerdicts: data.mutantVerdicts,
      runLog: data.runLog,
      models: data.models,
      usage: data.usage,
      costUsd: data.costUsd,
      costLabel: data.costLabel,
      durationMs: data.durationMs,
      version: data.version,
      ...(data.failure === undefined ? {} : { failure: data.failure }),
    },
    null,
    2,
  )}\n`;
}

/** Renders a report in the requested format. */
export function renderReport(data: ReportData, format: ReportFormat): string {
  return format === "json" ? renderJson(data) : renderMarkdown(data);
}
