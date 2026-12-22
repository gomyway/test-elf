import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatComplete } from "../src/llm.js";
import { modelId, modelProvider } from "../src/config.js";

const saved: Record<string, string | undefined> = {};
const names = [
  "TEST_ELF_MODEL_PROVIDER",
  "TEST_ELF_MODEL_BASE_URL",
  "TEST_ELF_MODEL_NAME",
  "TEST_ELF_MODEL_API_KEY",
  "TESTGAP_MODEL",
  "ANTHROPIC_CUSTOM_HEADERS",
];
beforeEach(() => {
  for (const name of names) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

describe("provider setting", () => {
  it("defaults to the OpenAI-compatible provider", () => {
    expect(modelProvider()).toBe("openai");
    process.env["TEST_ELF_MODEL_PROVIDER"] = "anthropic";
    expect(modelProvider()).toBe("anthropic");
    expect(modelId()).toBe("claude-sonnet-5-6");
    process.env["TEST_ELF_MODEL_NAME"] = "claude-haiku-5-5";
    expect(modelId()).toBe("claude-haiku-5-5");
  });

  it("sends OpenAI chat completions to the configured base URL", async () => {
    process.env["TEST_ELF_MODEL_BASE_URL"] = "http://model.test/v1";
    let seenUrl = "";
    const fetchImpl = (async (url: string) => {
      seenUrl = String(url);
      return new Response(
        JSON.stringify({
          model: "local-model",
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const result = await chatComplete({
      messages: [{ role: "user", content: "hi" }],
      model: "local-model",
      apiKey: "placeholder",
      fetchImpl,
    });
    expect(seenUrl).toBe("http://model.test/v1/chat/completions");
    expect(result.text).toBe("ok");
  });

  it("maps the Anthropic Messages API onto the same result", async () => {
    process.env["TEST_ELF_MODEL_PROVIDER"] = "anthropic";
    process.env["TEST_ELF_MODEL_BASE_URL"] = "http://route.test";
    let seenUrl = "";
    let body: Record<string, unknown> = {};
    let key = "";
    let sent: string[] = [];
    process.env["ANTHROPIC_CUSTOM_HEADERS"] = "authorization: Bearer other-account\nx-extra: 1";
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seenUrl = String(url);
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const request = new Request(String(url), init);
      key = request.headers.get("authorization") ?? request.headers.get("x-api-key") ?? "";
      sent = [...request.headers.keys()];
      return new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [{ type: "text", text: "drafted" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 10, output_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    const result = await chatComplete({
      messages: [
        { role: "system", content: "be brief" },
        { role: "user", content: "hi" },
      ],
      apiKey: "placeholder",
      fetchImpl,
      maxRetries: 0,
    });
    expect(seenUrl).toBe("http://route.test/v1/messages");
    expect(key.replace(/^Bearer /, "")).toBe("placeholder");
    expect(sent).not.toContain("x-extra");
    expect(body["system"]).toBe("be brief");
    expect(body["thinking"]).toEqual({ type: "adaptive" });
    expect(body["temperature"]).toBeUndefined();
    expect(result.text).toBe("drafted");
    expect(result.usage.totalTokens).toBe(14);
  });

  it("raises a refusal as an error", async () => {
    process.env["TEST_ELF_MODEL_PROVIDER"] = "anthropic";
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          id: "msg_2",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-5-6",
          content: [],
          stop_reason: "refusal",
          usage: { input_tokens: 1, output_tokens: 0 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    await expect(
      chatComplete({
        messages: [{ role: "user", content: "hi" }],
        apiKey: "placeholder",
        baseUrl: "http://route.test",
        fetchImpl,
        maxRetries: 0,
      }),
    ).rejects.toThrow(/refusal/);
  });
});
