import { describe, expect, it } from "vitest";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRunLogEntry,
  mutationScore,
  runLogLine,
  RunLogStream,
  type RunLogSource,
} from "../src/runlog.js";

const BASE: RunLogSource = {
  models: ["accounts/fireworks/models/llama-v3p1-8b-instruct"],
  usage: { promptTokens: 80, completionTokens: 40, reasoningTokens: 15, totalTokens: 120 },
  summary: { generated: 2, passOnHead: 4, dropped: 1, mocked: false },
  mutantVerdicts: [
    { state: "KILLED" },
    { state: "KILLED" },
    { state: "SURVIVED" },
    { state: "SURVIVED" },
  ],
  truncated: 0,
  testRepairs: [],
};

describe("RunLogStream", () => {
  it("appends and flushes one line per event without being closed", () => {
    const directory = mkdtempSync(join(tmpdir(), "testgap-runlog-"));
    const target = join(directory, "run-log.jsonl");
    try {
      writeFileSync(target, "");
      const stream = new RunLogStream(target);

      // Written as it happens, never closed: a crash must still leave every
      // line written so far on disk.
      stream.append({
        event: "start",
        time: "2026-12-17T00:00:00.000Z",
        command: "run",
      });
      stream.append({
        event: "attempt",
        time: "2026-12-17T00:00:01.000Z",
        model: "mock-model",
        tokens: 2,
      });

      const lines = readFileSync(target, "utf8")
        .split("\n")
        .filter((line) => line.length > 0);
      expect(lines).toHaveLength(2);
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({
        event: "start",
        command: "run",
      });
      expect(JSON.parse(lines[1] ?? "")).toMatchObject({
        event: "attempt",
        model: "mock-model",
        tokens: 2,
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("mutationScore", () => {
  it("is killed over evaluated mutants", () => {
    expect(mutationScore(BASE.mutantVerdicts)).toBe(0.5);
  });

  it("is null when nothing was mutated", () => {
    expect(mutationScore([])).toBeNull();
  });
});

describe("buildRunLogEntry", () => {
  it("names the model the response reported", () => {
    const entry = buildRunLogEntry(BASE, 3);

    expect(entry.model).toBe("accounts/fireworks/models/llama-v3p1-8b-instruct");
    expect(entry.tokens).toBe(120);
    expect(entry.promptTokens).toBe(80);
    expect(entry.completionTokens).toBe(40);
    expect(entry.reasoningTokens).toBe(15);
    expect(entry.functionsMapped).toBe(3);
    expect(entry.testsGenerated).toBe(2);
    expect(entry.passingOnHead).toBe(4);
    expect(entry.mutationScore).toBe(0.5);
    expect(entry.droppedTests).toBe(1);
    expect(Number.isNaN(Date.parse(entry.time))).toBe(false);
  });

  it("says mocked when a mocked run produced nothing", () => {
    const entry = buildRunLogEntry(
      {
        ...BASE,
        models: [],
        summary: { generated: 0, passOnHead: 0, dropped: 0, mocked: true },
        mutantVerdicts: [],
        truncated: 0,
      },
      2,
    );

    expect(entry.model).toBe("mocked");
    expect(entry.mutationScore).toBeNull();
    expect(entry.functionsMapped).toBe(2);
  });

  it("keeps the provider-reported model even when no test survived", () => {
    const entry = buildRunLogEntry(
      {
        ...BASE,
        models: ["accounts/fireworks/models/provider-reported"],
        usage: { promptTokens: 200, completionTokens: 121, reasoningTokens: 60, totalTokens: 321 },
        summary: { generated: 0, passOnHead: 0, dropped: 1, mocked: false },
        mutantVerdicts: [],
        truncated: 1,
      },
      2,
    );

    expect(entry.model).toBe("accounts/fireworks/models/provider-reported");
    expect(entry.tokens).toBe(321);
    expect(entry.promptTokens).toBe(200);
    expect(entry.completionTokens).toBe(121);
    expect(entry.reasoningTokens).toBe(60);
    expect(entry.testsGenerated).toBe(0);
    expect(entry.truncated).toBe(1);
  });

  it("records per-test repair attempts and repaired counts", () => {
    const entry = buildRunLogEntry(
      {
        ...BASE,
        testRepairs: [
          { id: "src/a.ts#a", repair_attempts: 1, repair_passes: 2, repaired: true },
          { id: "src/b.ts#b", repair_attempts: 0, repair_passes: 0, repaired: false },
        ],
      },
      2,
    );

    expect(entry.tests).toEqual([
      {
        id: "src/a.ts#a",
        repair_attempts: 1,
        repair_passes: 2,
        repaired: true,
        runner_config_error: null,
      },
      {
        id: "src/b.ts#b",
        repair_attempts: 0,
        repair_passes: 0,
        repaired: false,
        runner_config_error: null,
      },
    ]);
    expect(entry.repairAttempts).toBe(1);
    expect(entry.repairPasses).toBe(2);
    expect(entry.repaired).toBe(1);
    expect(JSON.parse(runLogLine(entry))).toMatchObject({
      tests: [
        { id: "src/a.ts#a", repair_attempts: 1, repair_passes: 2, repaired: true },
        { id: "src/b.ts#b", repair_attempts: 0, repair_passes: 0, repaired: false },
      ],
      repairAttempts: 1,
      repairPasses: 2,
      repaired: 1,
    });
  });

  it("records skipped mapped functions with their reasons", () => {
    const entry = buildRunLogEntry(
      {
        ...BASE,
        skipped: [
          { id: "src/a.ts#a", skip_reason: "tested" },
          { id: "src/b.ts#b", skip_reason: "max-functions" },
        ],
      },
      2,
    );

    expect(entry.skipped).toEqual([
      { id: "src/a.ts#a", skip_reason: "tested" },
      { id: "src/b.ts#b", skip_reason: "max-functions" },
    ]);
    expect(JSON.parse(runLogLine(entry))).toMatchObject({
      skipped: [
        { id: "src/a.ts#a", skip_reason: "tested" },
        { id: "src/b.ts#b", skip_reason: "max-functions" },
      ],
    });
  });

  it("is one JSON line", () => {
    const line = runLogLine(buildRunLogEntry(BASE, 1));

    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toMatchObject({
      model: "accounts/fireworks/models/llama-v3p1-8b-instruct",
      functionsMapped: 1,
    });
  });
});

describe("generation retry fields", () => {
  it("records retry_count and every attempt's model, finish_reason and tokens", () => {
    const entry = buildRunLogEntry(
      {
        ...BASE,
        attempts: [
          { model: "model-first", finish_reason: "length", tokens: 105 },
          { model: "model-second", finish_reason: "stop", tokens: 27 },
        ],
        retryCount: 1,
      },
      2,
    );

    expect(entry.retry_count).toBe(1);
    expect(entry.length_stops).toBe(1);
    expect(entry.empty_answers).toBe(0);
    expect(entry.attempts).toEqual([
      { model: "model-first", finish_reason: "length", empty: false, tokens: 105 },
      { model: "model-second", finish_reason: "stop", empty: false, tokens: 27 },
    ]);
  });

  it("defaults to zero retries and no attempts when none are given", () => {
    const entry = buildRunLogEntry(BASE, 1);

    expect(entry.retry_count).toBe(0);
    expect(entry.length_stops).toBe(0);
    expect(entry.empty_answers).toBe(0);
    expect(entry.budget_skips).toBe(0);
    expect(entry.attempts).toEqual([]);
  });
});
