import { describe, expect, it } from "vitest";
import {
  buildReportData,
  renderJson,
  renderMarkdown,
  renderReport,
  REPORT_MARKER,
  type ReportData,
  type ReportFacts,
} from "../src/report.js";

const FACTS: ReportFacts = {
  generated: 2,
  passOnHead: 4,
  dropped: 1,
  failedBaseline: 1,
  mocked: true,
  models: ["accounts/fireworks/models/fixture-reported"],
  providerModels: ["accounts/fireworks/models/fixture-reported"],
  truncated: 0,
      testRepairs: [],
  usageByModel: {
    "accounts/fireworks/models/fixture-reported": {
      promptTokens: 800,
      completionTokens: 200,
      totalTokens: 1000,
    },
  },
  usage: { promptTokens: 800, completionTokens: 200, totalTokens: 1000 },
  durationMs: 1234,
  functionsMapped: 1,
  headResults: [
    {
      file: ".testgap/applyDiscount.testgap.test.ts",
      name: "applyDiscount discounts and rounds to cents",
      status: "passed",
      durationMs: 1,
    },
  ],
  mutantVerdicts: [
    {
      mutantId: "src/price.ts#applyDiscount#m1",
      description: "flip < to >",
      state: "KILLED",
      line: 15,
    },
    {
      mutantId: "src/price.ts#applyDiscount#m2",
      description: "change 0 to 1",
      state: "SURVIVED",
      line: 15,
    },
  ],
  verifiedTests: [
    {
      functionId: "src/price.ts#applyDiscount",
      file: "src/price.ts",
      testFile: ".testgap/applyDiscount.testgap.test.ts",      code: [
        'import { describe, expect, it } from "vitest";',
        'import { applyDiscount } from "../src/price.js";',
        "",
        'describe("applyDiscount", () => {',
        '  it("discounts and rounds to cents", () => {',
        "    expect(applyDiscount(19.99, 10)).toBe(17.99);",
        "  });",
        "});",
        "",
      ].join("\n"),
      caught: [
        {
          id: "src/price.ts#applyDiscount#m1",
          description: "flip < to >",
          line: 15,
        },
        {
          id: "src/price.ts#applyDiscount#m6",
          description: "flip - to +",
          line: 18,
        },
      ],
      mutantsTotal: 6,
    },
  ],
  droppedTests: [
    {
      functionId: "src/coupon.ts#parseCoupon",
      testFile: ".testgap/parseCoupon.testgap.test.ts",
      reason: "passed all 6 mutants",
    },
    {
      functionId: "src/util.ts#clamp",
      testFile: ".testgap/clamp.testgap.test.ts",
      reason: "failed on the unchanged head",
    },
  ],
};

const DATA: ReportData = buildReportData(FACTS);

describe("renderMarkdown", () => {
  it("starts with the marker then the TestGap heading", () => {
    const lines = renderMarkdown(DATA).split("\n");

    expect(lines[0]).toBe(`<!-- ${REPORT_MARKER} -->`);
    expect(lines[1]).toBe("");
    expect(lines[2]).toBe("### TestGap");
  });

  it("matches the snapshot", () => {
    expect(renderMarkdown(DATA)).toMatchSnapshot();
  });

  it("uses a collapsible details block per verified test with code and file:line", () => {
    const markdown = renderMarkdown(DATA);

    expect(markdown).toContain("<details>");
    expect(markdown).toContain(
      "<summary><code>src/price.ts#applyDiscount</code> — kept <code>.testgap/applyDiscount.testgap.test.ts</code></summary>",
    );
    expect(markdown).toContain(
      "- `src/price.ts#applyDiscount#m1` (flip < to >) at src/price.ts:15",
    );
    expect(markdown).toContain("expect(applyDiscount(19.99, 10)).toBe(17.99);");
    expect(markdown).toContain("</details>");
  });

  it("keeps the summary counts consistent with the command line", () => {
    const markdown = renderMarkdown(DATA);

    // 1 verified + 1 dropped + 1 failed baseline: the failed baseline is not
    // counted as a drop even though it is listed with its reason.
    expect(markdown).toContain(
      "2 generated, 4 pass on head, 1 verified, 1 dropped, 1 failed baseline (mocked)",
    );
    expect(markdown).toContain(
      "- `.testgap/parseCoupon.testgap.test.ts` (`src/coupon.ts#parseCoupon`): passed all 6 mutants",
    );
    expect(markdown).toContain(
      "- `.testgap/clamp.testgap.test.ts` (`src/util.ts#clamp`): failed on the unchanged head",
    );
  });

  it("reports the returned model and leaves unknown pricing unknown", () => {
    const markdown = renderMarkdown(DATA);

    expect(markdown).toContain(
      "- Model reported by the provider: `accounts/fireworks/models/fixture-reported`",
    );
    expect(markdown).not.toContain("llama-v3p1-8b-instruct");
    expect(markdown).toContain("- tokens: 1000");
    expect(markdown).toContain("- estimated cost: not estimated");
    expect(markdown).toContain("- duration: 1234 ms");
    expect(markdown).toContain("- version: 0.1.0");
  });
});

describe("renderJson", () => {
  it("serialises the report with the marker and every field", () => {
    const parsed = JSON.parse(renderJson(DATA)) as {
      marker: string;
      summary: { generated: number; dropped: number; failedBaseline: number };
      verifiedTests: readonly {
        functionId: string;
        caught: readonly { line: number }[];
      }[];
      droppedTests: readonly { reason: string }[];
      headResults: readonly unknown[];
      mutantVerdicts: readonly unknown[];
      runLog: {
        model: string | null;
        functionsMapped: number;
        mutationScore: number | null;
      };
      models: readonly string[];
      usage: { totalTokens: number };
      costUsd: number | null;
      durationMs: number;
      version: string;
    };

    expect(parsed.marker).toBe(REPORT_MARKER);
    expect(parsed.summary.generated).toBe(2);
    expect(parsed.summary.dropped).toBe(1);
    expect(parsed.summary.failedBaseline).toBe(1);
    expect(parsed.verifiedTests[0]?.functionId).toBe(
      "src/price.ts#applyDiscount",
    );
    expect(parsed.verifiedTests[0]?.caught[0]?.line).toBe(15);
    expect(parsed.droppedTests).toHaveLength(2);
    expect(parsed.headResults).toHaveLength(1);
    expect(parsed.mutantVerdicts).toHaveLength(2);
    expect(parsed.runLog).toMatchObject({
      model: "accounts/fireworks/models/fixture-reported",
      functionsMapped: 1,
      mutationScore: 0.5,
    });
    expect(parsed.models).toEqual(["accounts/fireworks/models/fixture-reported"]);
    expect(parsed.usage.totalTokens).toBe(1000);
    expect(parsed.costUsd).toBeNull();
    expect(parsed.durationMs).toBe(1234);
    expect(parsed.version).toBe("0.1.0");
  });
});

describe("buildReportData cost", () => {
  it("sums the list price per reported model when every model is priced", () => {
    const data = buildReportData({
      generated: 1,
      passOnHead: 1,
      dropped: 0,
      failedBaseline: 0,
      mocked: false,
      models: ["accounts/fireworks/models/llama-v3p1-8b-instruct"],
      providerModels: ["accounts/fireworks/models/llama-v3p1-8b-instruct"],
      truncated: 0,
      testRepairs: [],
      usageByModel: {
        "accounts/fireworks/models/llama-v3p1-8b-instruct": {
          promptTokens: 500_000,
          completionTokens: 500_000,
          totalTokens: 1_000_000,
        },
      },
      usage: { promptTokens: 500_000, completionTokens: 500_000, totalTokens: 1_000_000 },
      durationMs: 10,
      functionsMapped: 1,
      headResults: [],
      mutantVerdicts: [],
      verifiedTests: [],
      droppedTests: [],
    });

    expect(data.costUsd).toBeCloseTo(0.2, 10);
  });

  it("returns no estimate when any reported model is unpriced", () => {
    const data = buildReportData({
      generated: 1,
      passOnHead: 1,
      dropped: 0,
      failedBaseline: 0,
      mocked: false,
      models: [
        "accounts/fireworks/models/llama-v3p1-8b-instruct",
        "accounts/fireworks/models/unpriced",
      ],
      providerModels: [
        "accounts/fireworks/models/llama-v3p1-8b-instruct",
        "accounts/fireworks/models/unpriced",
      ],
      truncated: 0,
      testRepairs: [],
      usageByModel: {
        "accounts/fireworks/models/llama-v3p1-8b-instruct": {
          promptTokens: 10,
          completionTokens: 10,
          totalTokens: 20,
        },
        "accounts/fireworks/models/unpriced": {
          promptTokens: 10,
          completionTokens: 10,
          totalTokens: 20,
        },
      },
      usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
      durationMs: 10,
      functionsMapped: 1,
      headResults: [],
      mutantVerdicts: [],
      verifiedTests: [],
      droppedTests: [],
    });

    expect(data.costUsd).toBeNull();
  });
});

describe("renderReport", () => {
  it("picks the renderer by format", () => {
    expect(renderReport(DATA, "md")).toBe(renderMarkdown(DATA));
    expect(renderReport(DATA, "json")).toBe(renderJson(DATA));
  });
});
