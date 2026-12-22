/**
 * Model client with two provider settings (Test Elf change to the ported file).
 *
 * `TEST_ELF_MODEL_PROVIDER` picks the wire format:
 *   - `openai` (default): any OpenAI-compatible chat completions endpoint at
 *     `TEST_ELF_MODEL_BASE_URL`, for example a self-hosted Ollama or vLLM.
 *   - `anthropic`: the Anthropic Messages API through the official SDK, at
 *     `TEST_ELF_MODEL_BASE_URL` or https://api.anthropic.com.
 * The model comes from `TEST_ELF_MODEL_NAME`. The key is read only from
 * `TEST_ELF_MODEL_API_KEY` in the environment; nothing is read from disk or
 * from repository files.
 *
 * Transient failures (HTTP 429 and 5xx) are retried with exponential backoff.
 * Every other failure is raised immediately as an `LlmError`.
 */

import Anthropic from "@anthropic-ai/sdk";
import { modelId, modelProvider, type ModelProvider } from "./config.js";

export { DEFAULT_MODEL, modelId, modelProvider } from "./config.js";

/** One message in the chat transcript. */
export interface ChatMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

/** Token accounting reported by the provider. */
export interface LlmUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** Reasoning tokens the provider broke out of the completion tokens. */
  readonly reasoningTokens: number;
  readonly totalTokens: number;
}

/** One provider attempt inside a single generation call. */
export interface LlmAttempt {
  /** Model the provider reported for this attempt. */
  readonly model: string;
  readonly finishReason: string | null;
  /** True when the attempt returned no answer text. */
  readonly empty?: boolean;
  readonly usage: LlmUsage;
}

/** Result of a successful completion. */
export interface LlmResult {
  readonly text: string;
  readonly model: string;
  readonly usage: LlmUsage;
  /** Wall-clock duration of the call, including retries, in milliseconds. */
  readonly ms: number;
  /**
   * `finish_reason` from the response; `length` means the output was cut off
   * at the token budget (the call already retried once with the budget
   * raised to the cap and low reasoning effort).
   */
  readonly finishReason: string | null;
  /** Number of retries inside this single generation call. */
  readonly retryCount: number;
  /** Every provider attempt made for this generation call, in order. */
  readonly attempts: readonly LlmAttempt[];
}

/** Options for one completion request. */
export interface ChatOptions {
  readonly messages: readonly ChatMessage[];
  readonly model?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
  /**
   * Accept a well-formed 200 response whose text is empty (used by the
   * model probe, where a reasoning model may spend the whole budget before
   * emitting text).
   */
  readonly allowEmptyText?: boolean;
  /**
   * Reasoning effort sent with the first request (for example "low"), so the
   * model spends less of the answer budget on reasoning from the start.
   */
  readonly reasoningEffort?: string;
  /**
   * Absolute wall-clock deadline, in epoch milliseconds, for this call
   * (including its retries). Once reached, the call stops and throws a
   * `TimeBudgetError` instead of sending another request.
   */
  readonly deadlineMs?: number;
  /**
   * Key override for mocked runs and tests. The CLI leaves this unset, so
   * real requests always read the key from the environment.
   */
  readonly apiKey?: string;
  /** Overrides the HTTP client; used by tests and by mocked runs. */
  readonly fetchImpl?: typeof fetch;
  /** Overrides the API base URL; used by tests and by mocked runs. */
  readonly baseUrl?: string;
  /** Provider override; defaults to `TEST_ELF_MODEL_PROVIDER`. */
  readonly provider?: ModelProvider;
  /** Retries after the first attempt. Default 3. */
  readonly maxRetries?: number;
  /** Overrides the backoff delay; used by tests. */
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Receives one line whenever a cut-off answer (finish_reason length) is
   * retried or cannot be raised further. Defaults to stderr.
   */
  readonly log?: (line: string) => void;
}

/** Details a failed attempt can still carry from the provider response. */
export interface LlmErrorDetails {
  readonly usage?: LlmUsage;
  readonly model?: string;
  readonly attempts?: readonly LlmAttempt[];
  readonly retryCount?: number;
}

/** A failed completion request. */
export class LlmError extends Error {
  readonly status: number | null;
  /** Usage the provider reported for the failed attempt, when it did. */
  readonly usage?: LlmUsage | undefined;
  /** Model the provider reported for the failed attempt, when it did. */
  readonly model?: string | undefined;
  /** Every provider attempt made for this generation call, when known. */
  readonly attempts?: readonly LlmAttempt[] | undefined;
  /** Retries made inside this generation call, when known. */
  readonly retryCount?: number | undefined;

  constructor(
    message: string,
    status: number | null,
    details?: LlmErrorDetails,
  ) {
    super(message);
    this.name = "LlmError";
    this.status = status;
    this.usage = details?.usage;
    this.model = details?.model;
    this.attempts = details?.attempts;
    this.retryCount = details?.retryCount;
  }
}

/** A generation call that ran out of its wall-clock time budget. */
export class TimeBudgetError extends LlmError {
  constructor(message: string, details?: LlmErrorDetails) {
    super(message, null, details);
    this.name = "TimeBudgetError";
  }
}

/** Default OpenAI-compatible base URL: a local Ollama server. */
export const DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
/** Default Anthropic Messages API base URL. */
export const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
/** Environment variable that holds the model API key. */
export const API_KEY_ENV = "TEST_ELF_MODEL_API_KEY";

const BASE_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 4_000;
/** Largest budget a cut-off retry may raise max_tokens to. */
export const MAX_TOKENS_CAP = 32_768;

/** Whether a key is present. Never returns or logs the key itself. */
export function hasApiKey(): boolean {
  const key = process.env[API_KEY_ENV];
  return key !== undefined && key.length > 0;
}

function backoffMs(attempt: number): number {
  return Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
}

interface ChatCompletionResponse {
  readonly model?: string;
  readonly choices?: readonly {
    readonly message?: { readonly content?: string };
    readonly finish_reason?: string;
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly total_tokens?: number;
    readonly completion_tokens_details?: {
      readonly reasoning_tokens?: number;
    };
  };
}

function readUsage(response: ChatCompletionResponse): LlmUsage {
  const usage = response.usage;
  const promptTokens = usage?.prompt_tokens ?? 0;
  const completionTokens = usage?.completion_tokens ?? 0;
  return {
    promptTokens,
    completionTokens,
    reasoningTokens:
      usage?.completion_tokens_details?.reasoning_tokens ?? 0,
    totalTokens: usage?.total_tokens ?? promptTokens + completionTokens,
  };
}

/**
 * Requests one chat completion and returns the text, model, usage and elapsed
 * time.
 *
 * Throws `LlmError` when the key is missing, when the request fails
 * permanently, or when every retry is exhausted.
 */
export async function chatComplete(options: ChatOptions): Promise<LlmResult> {
  const apiKey = options.apiKey ?? process.env[API_KEY_ENV];
  if (apiKey === undefined || apiKey.length === 0) {
    throw new LlmError(`${API_KEY_ENV} not set`, null);
  }
  const provider: ModelProvider = options.provider ?? modelProvider();
  if (provider === "anthropic") {
    return anthropicComplete(options, apiKey);
  }

  const doFetch = options.fetchImpl ?? fetch;
  const configuredBase = process.env["TEST_ELF_MODEL_BASE_URL"];
  const baseUrl =
    options.baseUrl ??
    (configuredBase !== undefined && configuredBase.length > 0
      ? configuredBase
      : DEFAULT_BASE_URL);
  const url = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const model = options.model ?? modelId();
  const maxRetries = options.maxRetries ?? 3;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));

  let currentMaxTokens = options.maxTokens ?? 256;
  let currentModel = model;
  let lowEffortRetried = false;
  let autoRetried = false;
  let fetchRetried = false;
  const deadline = options.deadlineMs;
  const remainingMs = (): number =>
    deadline === undefined ? Number.POSITIVE_INFINITY : deadline - Date.now();
  const attempts: LlmAttempt[] = [];
  const totalUsage = (): LlmUsage =>
    attempts.reduce<LlmUsage>(
      (sum, entry) => ({
        promptTokens: sum.promptTokens + entry.usage.promptTokens,
        completionTokens: sum.completionTokens + entry.usage.completionTokens,
        reasoningTokens: sum.reasoningTokens + entry.usage.reasoningTokens,
        totalTokens: sum.totalTokens + entry.usage.totalTokens,
      }),
      { promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: 0 },
    );

  const budgetError = (message: string, reported?: string): TimeBudgetError => {
    const modelName =
      reported ?? attempts[attempts.length - 1]?.model ?? undefined;
    return new TimeBudgetError(message, {
      usage: totalUsage(),
      ...(modelName === undefined ? {} : { model: modelName }),
      attempts,
      retryCount: Math.max(0, attempts.length - 1),
    });
  };

  const started = Date.now();
  for (let attempt = 0; ; attempt += 1) {
    const remainingBeforeRequest = remainingMs();
    if (remainingBeforeRequest <= 0) {
      throw budgetError("generation time budget spent before the request");
    }
    const body = JSON.stringify({
      model: currentModel,
      messages: options.messages,
      max_tokens: currentMaxTokens,
      temperature: options.temperature ?? 0,
      // Generation asks for low reasoning effort from the first request so
      // more of the answer budget is left for the test file itself; the
      // cut-off retry keeps low effort as well.
      ...(lowEffortRetried
        ? { reasoning_effort: "low" }
        : options.reasoningEffort !== undefined
          ? { reasoning_effort: options.reasoningEffort }
          : {}),
    });
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
        },
        body,
        ...(deadline === undefined
          ? {}
          : { signal: AbortSignal.timeout(Math.max(1, remainingBeforeRequest)) }),
      });
    } catch (error) {
      if (deadline !== undefined && remainingMs() <= 0) {
        throw budgetError("generation time budget spent during the request");
      }
      const message = error instanceof Error ? error.message : String(error);
      const cause = (error as { cause?: { code?: string } }).cause?.code;
      const transient =
        /fetch failed/i.test(message) ||
        (typeof cause === "string" &&
          [
            "ECONNRESET",
            "ECONNREFUSED",
            "ETIMEDOUT",
            "EAI_AGAIN",
            "ENOTFOUND",
            "UND_ERR_SOCKET",
            "UND_ERR_CONNECT_TIMEOUT",
          ].includes(cause));
      if (transient && !fetchRetried) {
        // A transient transport failure gets one retry with backoff, at most
        // two attempts in all; the failed attempt has no usage to count.
        if (remainingMs() <= 0) {
          throw budgetError("generation time budget spent before the fetch retry");
        }
        fetchRetried = true;
        log(
          `generation request failed with a transient fetch error (${message}); retrying once with backoff`,
        );
        await sleep(backoffMs(0));
        continue;
      }
      throw new LlmError(`generation request failed: ${message}`, null);
    }

    if (response.ok) {
      let data: ChatCompletionResponse;
      try {
        data = (await response.json()) as ChatCompletionResponse;
      } catch {
        throw new LlmError(
          `model response JSON was invalid (HTTP ${response.status})`,
          response.status,
        );
      }
      const text = data.choices?.[0]?.message?.content ?? "";
      const finishReason = data.choices?.[0]?.finish_reason ?? null;
      const reportedModel = data.model ?? currentModel;
      const empty = text.trim().length === 0;
      attempts.push({
        model: reportedModel,
        finishReason,
        empty,
        usage: readUsage(data),
      });
      if (options.allowEmptyText !== true) {
        const cutOff = finishReason === "length";
        if (cutOff || empty) {
          // Output was cut off at the budget or came back empty (reasoning
          // tokens can consume the whole budget): retry once with the answer
          // budget raised close to the cap and low reasoning effort, so more
          // of it is left for the test file itself.
          const raised =
            currentMaxTokens >= MAX_TOKENS_CAP
              ? currentMaxTokens
              : MAX_TOKENS_CAP;
          const canRaise = raised > currentMaxTokens;
          if (!lowEffortRetried && (canRaise || empty)) {
            if (remainingMs() <= 0) {
              throw budgetError(
                "generation time budget spent before the retry",
                reportedModel,
              );
            }
            lowEffortRetried = true;
            const budgetNote = canRaise
              ? `max_tokens=${currentMaxTokens} raised to ${raised}`
              : `max_tokens=${currentMaxTokens} (already at the cap)`;
            if (cutOff) {
              log(
                `model answer cut off at the token budget (finish_reason: length); retrying once with ${budgetNote} and low reasoning effort`,
              );
            } else {
              log(
                `model returned an empty answer (finish_reason: ${
                  finishReason ?? "none"
                }); retrying once with ${budgetNote} and low reasoning effort`,
              );
            }
            currentMaxTokens = raised;
            continue;
          }
          if (cutOff && !empty) {
            log(
              `model answer cut off at the token budget (finish_reason: length); max_tokens is already at the cap (${MAX_TOKENS_CAP})`,
            );
          }
        }
        if (empty) {
          if (!autoRetried) {
            // Still empty after the raised-budget retry: one more fresh call
            // on model auto so the route can pick another model.
            if (remainingMs() <= 0) {
              throw budgetError(
                "generation time budget spent before the fresh auto call",
                reportedModel,
              );
            }
            autoRetried = true;
            currentModel = "auto";
            log(
              `model returned an empty answer (finish_reason: ${
                finishReason ?? "none"
              }); retrying once as a fresh call with model auto`,
            );
            continue;
          }
          throw new LlmError(
            `model returned an empty answer: text was empty (HTTP ${response.status}, finish_reason: ${
              finishReason ?? "none"
            })`,
            response.status,
            {
              usage: totalUsage(),
              model: reportedModel,
              attempts,
              retryCount: attempts.length - 1,
            },
          );
        }
      }
      return {
        text,
        model: reportedModel,
        usage: totalUsage(),
        ms: Date.now() - started,
        finishReason,
        retryCount: attempts.length - 1,
        attempts,
      };
    }

    const status = response.status;
    const retryable = status === 429 || status >= 500;
    if (retryable && attempt < maxRetries) {
      if (remainingMs() <= 0) {
        throw budgetError("generation time budget spent before the HTTP retry");
      }
      await sleep(backoffMs(attempt));
      continue;
    }

    const detail = (await response.text()).slice(0, 500);
    throw new LlmError(
      `chat completion failed with HTTP ${status}${
        detail.length > 0 ? `: ${detail}` : ""
      }`,
      status,
    );
  }
}

/** Default token budget for the small model probe. */
export const PROBE_MAX_TOKENS = 1024;

/** Options for the model probe. */
export interface ProbeOptions {
  readonly model: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly apiKey?: string;
  readonly maxTokens?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Makes one small call to check that a model answers at all.
 *
 * A 200 response with a well-formed body passes even when the text is empty,
 * because a reasoning model can spend the whole budget before emitting text.
 */
export async function probeModel(options: ProbeOptions): Promise<LlmResult> {
  return chatComplete({
    messages: [{ role: "user", content: "ping" }],
    model: options.model,
    maxTokens: options.maxTokens ?? PROBE_MAX_TOKENS,
    allowEmptyText: true,
    ...(options.baseUrl === undefined ? {} : { baseUrl: options.baseUrl }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });
}

/** Effort sent to the Anthropic Messages API (`TEST_ELF_MODEL_EFFORT`). */
export function anthropicEffort(): "low" | "medium" | "high" | "xhigh" | "max" {
  const value = process.env["TEST_ELF_MODEL_EFFORT"];
  return value === "medium" || value === "high" || value === "xhigh" || value === "max"
    ? value
    : "low";
}

/**
 * Environment variables the Anthropic SDK reads on its own. They are hidden
 * while the client is built, so only `TEST_ELF_MODEL_API_KEY` and
 * `TEST_ELF_MODEL_BASE_URL` decide where requests go and which credential
 * they carry (a host's `ANTHROPIC_CUSTOM_HEADERS` can hold an authorization
 * header for another account, which must never reach the product's calls).
 */
const SDK_ENV = [
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_PROFILE",
] as const;

function withoutAnthropicEnv<T>(build: () => T): T {
  const saved = new Map<string, string>();
  for (const name of SDK_ENV) {
    const value = process.env[name];
    if (value !== undefined) {
      saved.set(name, value);
      delete process.env[name];
    }
  }
  try {
    return build();
  } finally {
    for (const [name, value] of saved) process.env[name] = value;
  }
}

/**
 * One completion through the Anthropic Messages API, mapped onto the same
 * result shape as the OpenAI-compatible path. Thinking is adaptive (current
 * models refuse `disabled`), depth is set by effort, and no temperature is
 * sent. The base URL is always passed explicitly, so an `ANTHROPIC_BASE_URL`
 * in the environment is never used.
 */
async function anthropicComplete(
  options: ChatOptions,
  apiKey: string,
): Promise<LlmResult> {
  const configuredBase = process.env["TEST_ELF_MODEL_BASE_URL"];
  const baseURL =
    options.baseUrl ??
    (configuredBase !== undefined && configuredBase.length > 0
      ? configuredBase
      : DEFAULT_ANTHROPIC_BASE_URL);
  const remaining =
    options.deadlineMs === undefined ? undefined : options.deadlineMs - Date.now();
  if (remaining !== undefined && remaining <= 0) {
    throw new TimeBudgetError("generation time budget spent before the request");
  }
  const client = withoutAnthropicEnv(() => new Anthropic({
    apiKey,
    authToken: null,
    baseURL,
    maxRetries: options.maxRetries ?? 3,
    ...(remaining === undefined ? {} : { timeout: Math.max(1, remaining) }),
    ...(options.fetchImpl === undefined ? {} : { fetch: options.fetchImpl }),
  }));
  const system = options.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n");
  const messages: Anthropic.MessageParam[] = options.messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role as "user" | "assistant",
      content: message.content,
    }));
  const model = options.model ?? modelId();
  const started = Date.now();
  let response: Anthropic.Message;
  try {
    response = await client.messages.create({
      model,
      max_tokens: Math.min(options.maxTokens ?? 16_000, 16_000),
      thinking: { type: "adaptive" },
      output_config: { effort: anthropicEffort() },
      ...(system.length > 0 ? { system } : {}),
      messages,
    });
  } catch (error) {
    if (error instanceof Anthropic.APIConnectionTimeoutError) {
      throw new TimeBudgetError("generation time budget spent during the request");
    }
    if (error instanceof Anthropic.APIError) {
      throw new LlmError(
        `messages request failed with HTTP ${error.status ?? "none"}: ${error.message.slice(0, 500)}`,
        typeof error.status === "number" ? error.status : null,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new LlmError(`messages request failed: ${message}`, null);
  }
  const text = response.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
  const usage: LlmUsage = {
    promptTokens: response.usage.input_tokens,
    completionTokens: response.usage.output_tokens,
    reasoningTokens: 0,
    totalTokens: response.usage.input_tokens + response.usage.output_tokens,
  };
  const finishReason =
    response.stop_reason === "max_tokens" ? "length" : (response.stop_reason ?? null);
  const attempt: LlmAttempt = {
    model: response.model,
    finishReason,
    empty: text.trim().length === 0,
    usage,
  };
  if (response.stop_reason === "refusal") {
    throw new LlmError("model declined the request (stop_reason: refusal)", 200, {
      usage,
      model: response.model,
      attempts: [attempt],
      retryCount: 0,
    });
  }
  if (attempt.empty === true && options.allowEmptyText !== true) {
    throw new LlmError(
      `model returned an empty answer (stop_reason: ${response.stop_reason ?? "none"})`,
      200,
      { usage, model: response.model, attempts: [attempt], retryCount: 0 },
    );
  }
  return {
    text,
    model: response.model,
    usage,
    ms: Date.now() - started,
    finishReason,
    retryCount: 0,
    attempts: [attempt],
  };
}
