import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatComplete,
  DEFAULT_MODEL,
  LlmError,
  modelId,
  probeModel,
} from "../src/llm.js";

const RESPONSE_BODY = {
  model: "accounts/fireworks/models/llama-v3p1-8b-instruct",
  choices: [{ message: { role: "assistant", content: "pong" } }],
  usage: { prompt_tokens: 18, completion_tokens: 1, total_tokens: 19 },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function asFetch(
  impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return impl as typeof fetch;
}

const messages = [{ role: "user" as const, content: "ping" }];

let savedKey: string | undefined;
let savedModel: string | undefined;

beforeEach(() => {
  savedKey = process.env["TEST_ELF_MODEL_API_KEY"];
  savedModel = process.env["TESTGAP_MODEL"];
  process.env["TEST_ELF_MODEL_API_KEY"] = "test-key-not-real";
  delete process.env["TESTGAP_MODEL"];
});

afterEach(() => {
  if (savedKey === undefined) {
    delete process.env["TEST_ELF_MODEL_API_KEY"];
  } else {
    process.env["TEST_ELF_MODEL_API_KEY"] = savedKey;
  }
  if (savedModel === undefined) {
    delete process.env["TESTGAP_MODEL"];
  } else {
    process.env["TESTGAP_MODEL"] = savedModel;
  }
  vi.restoreAllMocks();
});

describe("chatComplete", () => {
  it("returns text, model, usage and elapsed time from the response", async () => {
    const fetchMock = vi.fn(async () => jsonResponse(RESPONSE_BODY));

    const result = await chatComplete({
      messages,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
    });

    expect(result.text).toBe("pong");
    expect(result.model).toBe(RESPONSE_BODY.model);
    expect(result.usage).toEqual({
      promptTokens: 18,
      completionTokens: 1,
      reasoningTokens: 0,
      totalTokens: 19,
    });
    expect(result.ms).toBeGreaterThanOrEqual(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends the key, the model and the messages to the chat endpoint", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchMock = asFetch(async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      return jsonResponse(RESPONSE_BODY);
    });

    await chatComplete({
      messages,
      model: "accounts/fireworks/models/custom-open-weight",
      baseUrl: "https://example.invalid/v1",
      fetchImpl: fetchMock,
      sleep: async () => {},
    });

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe("https://example.invalid/v1/chat/completions");
    const headers = call?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer test-key-not-real");
    const body = JSON.parse(String(call?.init.body)) as {
      model: string;
      messages: unknown;
    };
    expect(body.model).toBe("accounts/fireworks/models/custom-open-weight");
    expect(body.messages).toEqual(messages);
  });

  it("retries a 429 with backoff and then succeeds", async () => {
    const delays: number[] = [];
    let calls = 0;
    const fetchMock = vi.fn(async () => {
      calls += 1;
      return calls === 1
        ? jsonResponse({ error: "rate limited" }, 429)
        : jsonResponse(RESPONSE_BODY);
    });

    const result = await chatComplete({
      messages,
      fetchImpl: asFetch(fetchMock),
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(result.text).toBe("pong");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([250]);
  });

  it("retries 5xx responses and raises once retries are exhausted", async () => {
    const delays: number[] = [];
    const fetchMock = vi.fn(async () => jsonResponse({ error: "boom" }, 503));

    await expect(
      chatComplete({
        messages,
        maxRetries: 2,
        fetchImpl: asFetch(fetchMock),
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toMatchObject({ status: 503 });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([250, 500]);
  });

  it("retries once with the budget raised to the cap when finish_reason is length", async () => {
    const budgets: number[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        max_tokens: number;
      };
      budgets.push(body.max_tokens);
      return budgets.length === 1
        ? jsonResponse({
            model: RESPONSE_BODY.model,
            choices: [
              {
                message: { role: "assistant", content: "import {" },
                finish_reason: "length",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 16, total_tokens: 26 },
          })
        : jsonResponse({
            model: RESPONSE_BODY.model,
            choices: [
              {
                message: { role: "assistant", content: "import { it } from 'vitest';" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
          });
    });

    const result = await chatComplete({
      messages,
      maxTokens: 1024,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
    });

    expect(budgets).toEqual([1024, 32_768]);
    expect(result.finishReason).toBe("stop");
    expect(result.text).toContain("vitest");
  });

  it("returns finishReason length when the capped budget is still truncated", async () => {
    const budgets: number[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        max_tokens: number;
      };
      budgets.push(body.max_tokens);
      return jsonResponse({
        model: RESPONSE_BODY.model,
        choices: [
          {
            message: { role: "assistant", content: "import {" },
            finish_reason: "length",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 16, total_tokens: 26 },
      });
    });

    const result = await chatComplete({
      messages,
      maxTokens: 1024,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
    });

    expect(budgets).toEqual([1024, 32_768]);
    expect(result.finishReason).toBe("length");
  });

  it("logs the cut-off retry with both budgets and sends low reasoning effort", async () => {
    const bodies: {
      max_tokens: number;
      reasoning_effort?: string;
    }[] = [];
    const logged: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        max_tokens: number;
        reasoning_effort?: string;
      };
      bodies.push(body);
      return bodies.length === 1
        ? jsonResponse({
            model: RESPONSE_BODY.model,
            choices: [
              { message: { role: "assistant", content: "import {" }, finish_reason: "length" },
            ],
          })
        : jsonResponse({
            model: RESPONSE_BODY.model,
            choices: [
              { message: { role: "assistant", content: "import { it } from 'vitest';" }, finish_reason: "stop" },
            ],
          });
    });

    const result = await chatComplete({
      messages,
      maxTokens: 4_096,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
      log: (line) => logged.push(line),
    });

    // The retry raises the budget close to the cap and asks for low
    // reasoning effort so more of the budget is left for the answer.
    expect(bodies.map((body) => body.max_tokens)).toEqual([4_096, 32_768]);
    expect(bodies[0]?.reasoning_effort).toBeUndefined();
    expect(bodies[1]?.reasoning_effort).toBe("low");
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("finish_reason: length");
    expect(logged[0]).toContain("max_tokens=4096");
    expect(logged[0]).toContain("raised to 32768");
    expect(logged[0]).toContain("low reasoning effort");
    expect(result.finishReason).toBe("stop");
  });

  it("does not raise the budget past the cap when it is already there", async () => {
    const budgets: number[] = [];
    const logged: string[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        max_tokens: number;
      };
      budgets.push(body.max_tokens);
      return jsonResponse({
        model: RESPONSE_BODY.model,
        choices: [
          { message: { role: "assistant", content: "import { it } from 'vitest';" }, finish_reason: "length" },
        ],
      });
    });

    const result = await chatComplete({
      messages,
      maxTokens: 32_768,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
      log: (line) => logged.push(line),
    });

    expect(budgets).toEqual([32_768]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("cap");
    expect(result.finishReason).toBe("length");
  });

  it("keeps the provider usage and model on a failed cut-off attempt", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        model: RESPONSE_BODY.model,
        choices: [
          { message: { role: "assistant", content: "" }, finish_reason: "length" },
        ],
        usage: {
          prompt_tokens: 5,
          completion_tokens: 2048,
          completion_tokens_details: { reasoning_tokens: 1_800 },
          total_tokens: 2053,
        },
      }),
    );

    let failure: unknown;
    try {
      await chatComplete({
        messages,
        maxTokens: 1024,
        fetchImpl: asFetch(fetchMock),
        sleep: async () => {},
        log: () => {},
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(LlmError);
    expect((failure as LlmError).usage).toEqual({
      promptTokens: 15,
      completionTokens: 6144,
      reasoningTokens: 5_400,
      totalTokens: 6159,
    });
    expect((failure as LlmError).model).toBe(RESPONSE_BODY.model);
    expect((failure as LlmError).retryCount).toBe(2);
    expect((failure as LlmError).attempts).toHaveLength(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("sends low reasoning effort and the larger budget on the first request", async () => {
    const bodies: { max_tokens: number; reasoning_effort?: string }[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(
        JSON.parse(String(init?.body ?? "{}")) as {
          max_tokens: number;
          reasoning_effort?: string;
        },
      );
      return jsonResponse({
        model: RESPONSE_BODY.model,
        choices: [
          { message: { role: "assistant", content: "pong" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    });

    const result = await chatComplete({
      messages,
      maxTokens: 32_768,
      reasoningEffort: "low",
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning_effort).toBe("low");
    expect(bodies[0]?.max_tokens).toBe(32_768);
    expect(result.finishReason).toBe("stop");
  });

  it("does not retry a 400", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ error: "bad" }, 400));

    const failure = chatComplete({
      messages,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
    });

    await expect(failure).rejects.toBeInstanceOf(LlmError);
    await expect(failure).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("fails without calling the network when the key is missing", async () => {
    delete process.env["TEST_ELF_MODEL_API_KEY"];
    const fetchMock = vi.fn(async () => jsonResponse(RESPONSE_BODY));

    await expect(
      chatComplete({ messages, fetchImpl: asFetch(fetchMock) }),
    ).rejects.toMatchObject({
      message: "TEST_ELF_MODEL_API_KEY not set",
      status: null,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("modelId", () => {
  it("defaults to an open-weight Fireworks model", () => {
    expect(modelId()).toBe(DEFAULT_MODEL);
    expect(DEFAULT_MODEL).toBe("auto");
  });

  it("honours TESTGAP_MODEL", () => {
    process.env["TESTGAP_MODEL"] = "accounts/fireworks/models/other";

    expect(modelId()).toBe("accounts/fireworks/models/other");
  });
});

describe("chatComplete strict responses", () => {
  it("reports HTTP 404 as an LlmError naming the status", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: "Model not found" }, 404),
    );

    await expect(
      chatComplete({ messages, fetchImpl: asFetch(fetchMock), sleep: async () => {} }),
    ).rejects.toMatchObject({ status: 404 });
    try {
      await chatComplete({ messages, fetchImpl: asFetch(fetchMock), sleep: async () => {} });
    } catch (error) {
      expect((error as Error).message).toContain("HTTP 404");
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats an unparsable answer as a model error", async () => {
    const fetchMock = vi.fn(
      async () => new Response("not json at all", { status: 200 }),
    );

    await expect(
      chatComplete({ messages, fetchImpl: asFetch(fetchMock), sleep: async () => {} }),
    ).rejects.toMatchObject({ status: 200 });
  });

  it("treats an empty answer as a model error", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        model: RESPONSE_BODY.model,
        choices: [{ message: { role: "assistant", content: "   " }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
      }),
    );

    await expect(
      chatComplete({ messages, fetchImpl: asFetch(fetchMock), sleep: async () => {} }),
    ).rejects.toMatchObject({ status: 200 });
  });
});

describe("probeModel", () => {
  it("passes on 200 with empty text and finish_reason length, reporting the provider model", async () => {
    const bodies: { max_tokens: number }[] = [];
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { max_tokens: number });
      return jsonResponse({
        model: "accounts/fireworks/models/provider-auto",
        choices: [
          { message: { role: "assistant", content: "" }, finish_reason: "length" },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 1024, total_tokens: 1029 },
      });
    });

    const result = await probeModel({
      model: "auto",
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.max_tokens).toBe(1024);
    expect(result.model).toBe("accounts/fireworks/models/provider-auto");
    expect(result.finishReason).toBe("length");
  });

  it("fails on an invalid JSON body", async () => {
    const fetchMock = vi.fn(async () => new Response("not json", { status: 200 }));

    await expect(
      probeModel({ model: "auto", fetchImpl: asFetch(fetchMock), sleep: async () => {} }),
    ).rejects.toMatchObject({ status: 200 });
  });
});

describe("LLM error causes", () => {
  it("names empty text and the finish_reason on an empty generation answer", async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        model: RESPONSE_BODY.model,
        choices: [
          { message: { role: "assistant", content: "" }, finish_reason: "length" },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 2048, total_tokens: 2053 },
      }),
    );

    let message = "";
    try {
      await chatComplete({ messages, maxTokens: 1024, fetchImpl: asFetch(fetchMock), sleep: async () => {} });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("empty");
    expect(message).toContain("text was empty");
    expect(message).toContain("finish_reason: length");
    expect(message).toContain("HTTP 200");
  });

  it("says the JSON was invalid for an unparsable answer", async () => {
    const fetchMock = vi.fn(async () => new Response("<html>oops</html>", { status: 200 }));

    let message = "";
    try {
      await chatComplete({ messages, fetchImpl: asFetch(fetchMock), sleep: async () => {} });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("JSON was invalid");
    expect(message).toContain("HTTP 200");
  });
});

describe("transient fetch failures", () => {
  it("retries once with backoff on fetch failed and counts usage once", async () => {
    let calls = 0;
    const delays: number[] = [];
    const fetchMock = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new TypeError("fetch failed");
      }
      return jsonResponse(RESPONSE_BODY);
    });

    const result = await chatComplete({
      messages,
      model: "auto",
      fetchImpl: asFetch(fetchMock),
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([250]);
    expect(result.usage).toMatchObject({
      promptTokens: 18,
      completionTokens: 1,
      totalTokens: 19,
    });
  });

  it("fails with a clear error after two fetch failures", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });

    await expect(
      chatComplete({
        messages,
        model: "auto",
        fetchImpl: asFetch(fetchMock),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/generation request failed: fetch failed/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("empty-answer retries", () => {
  function emptyLength(model: string): Response {
    return jsonResponse({
      model,
      choices: [
        { message: { role: "assistant", content: "" }, finish_reason: "length" },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 100, total_tokens: 105 },
    });
  }
  function answer(model: string, text: string): Response {
    return jsonResponse({
      model,
      choices: [
        { message: { role: "assistant", content: text }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 20, total_tokens: 27 },
    });
  }

  it("retries an empty cut-off answer once and counts it as one generation", async () => {
    const bodies: { model: string; max_tokens: number; reasoning_effort?: string }[] = [];
    let call = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { model: string; max_tokens: number });
      call += 1;
      return call === 1
        ? emptyLength("model-first")
        : answer("model-second", "import { it } from 'vitest';");
    });

    const result = await chatComplete({
      messages,
      model: "auto",
      maxTokens: 1024,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
      log: () => {},
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.retryCount).toBe(1);
    expect(result.attempts.map((a) => a.model)).toEqual(["model-first", "model-second"]);
    expect(result.attempts.map((a) => a.finishReason)).toEqual(["length", "stop"]);
    expect(result.usage.totalTokens).toBe(105 + 27);
    expect(bodies[1]?.reasoning_effort).toBe("low");
    expect(bodies[1]?.max_tokens).toBeGreaterThan(1024);
  });

  it("makes a third fresh call on model auto when the retry is also empty", async () => {
    const bodies: { model: string }[] = [];
    let call = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { model: string });
      call += 1;
      if (call === 1) return emptyLength("model-first");
      if (call === 2) return emptyLength("model-second");
      return answer("model-third", "import { it } from 'vitest';");
    });

    const result = await chatComplete({
      messages,
      model: "accounts/fireworks/models/pinned",
      maxTokens: 1024,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
      log: () => {},
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(bodies[0]?.model).toBe("accounts/fireworks/models/pinned");
    expect(bodies[2]?.model).toBe("auto");
    expect(result.retryCount).toBe(2);
    expect(result.attempts.map((a) => a.model)).toEqual([
      "model-first",
      "model-second",
      "model-third",
    ]);
    expect(result.usage.totalTokens).toBe(105 + 105 + 27);
  });

  it("retries an empty stop answer once with a larger budget and low effort", async () => {
    const bodies: { model: string; max_tokens: number; reasoning_effort?: string }[] = [];
    const logged: string[] = [];
    let call = 0;
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as { model: string; max_tokens: number });
      call += 1;
      if (call === 1) {
        return jsonResponse({
          model: "model-empty",
          choices: [
            { message: { role: "assistant", content: "  " }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 10, total_tokens: 15 },
        });
      }
      return answer("model-second", "import { it } from 'vitest';");
    });

    const result = await chatComplete({
      messages,
      model: "auto",
      maxTokens: 2048,
      fetchImpl: asFetch(fetchMock),
      sleep: async () => {},
      log: (line) => logged.push(line),
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies[1]?.max_tokens).toBe(32_768);
    expect(bodies[1]?.reasoning_effort).toBe("low");
    expect(logged[0]).toContain("empty answer");
    expect(logged[0]).toContain("low reasoning effort");
    expect(result.attempts.map((a) => a.empty)).toEqual([true, false]);
  });

  it("stops with TimeBudgetError before sending a request past the deadline", async () => {
    const fetchMock = vi.fn(async () => answer("model", "text"));
    await expect(
      chatComplete({
        messages,
        maxTokens: 1024,
        deadlineMs: 1,
        fetchImpl: asFetch(fetchMock),
        sleep: async () => {},
        log: () => {},
      }),
    ).rejects.toMatchObject({ name: "TimeBudgetError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails clearly when three attempts are all empty", async () => {
    const fetchMock = vi.fn(async () => emptyLength("model-empty"));

    await expect(
      chatComplete({
        messages,
        model: "auto",
        maxTokens: 1024,
        fetchImpl: asFetch(fetchMock),
        sleep: async () => {},
        log: () => {},
      }),
    ).rejects.toThrow(/empty answer: text was empty.*finish_reason: length/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
