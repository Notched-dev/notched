import type { ModelCallInput, ModelCallResult, ModelProvider, ProviderEnvironment } from "./types.js";
import { loadProviderEnvironment } from "./env.js";

export interface OpenRouterOptions {
  projectRoot?: string;
  getEnvironment?: () => Promise<ProviderEnvironment>;
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
  /**
   * How OpenRouter picks among the providers that serve a model. Default "latency": every Notched call happens while
   * someone waits (a prompt, a tool call, a stop). Measured 2026-12-05 on google/gemini-3.1-flash-lite with a
   * Council-sized call: median 1.50 s with OpenRouter's default routing, 1.14 s with "latency" (slowest of 8: 1.92 s
   * vs 1.20 s), at the same price. "default" leaves it to OpenRouter (it weighs price). The call's actual cost is
   * recorded either way.
   */
  routing?: "latency" | "throughput" | "price" | "default";
}

export class OpenRouterProvider implements ModelProvider {
  readonly id = "openrouter";
  private readonly fetchImpl: typeof globalThis.fetch;
  constructor(private readonly options: OpenRouterOptions = {}) { this.fetchImpl = options.fetch ?? globalThis.fetch; }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY is not configured.");
    const response = await requestWithTimeout(this.fetchImpl, `${this.options.baseUrl ?? "https://openrouter.ai/api/v1"}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.OPENROUTER_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: input.model,
        messages: input.messages,
        max_tokens: input.maxOutputTokens,
        ...(input.thinking ? { reasoning: { effort: input.thinking } } : {}),
        ...((this.options.routing ?? "latency") === "default" ? {} : { provider: { sort: this.options.routing ?? "latency" } }),
        ...(input.jsonSchema ? { response_format: { type: "json_schema", json_schema: { name: input.jsonSchema.name, strict: input.jsonSchema.strict ?? true, schema: input.jsonSchema.schema } } } : {}),
      }),
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError("OpenRouter", response.status);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !Array.isArray(body.choices) || !isRecord(body.choices[0]) || !isRecord(body.choices[0].message) || typeof body.choices[0].message.content !== "string") {
      throw new Error("OpenRouter returned an invalid completion response.");
    }
    if (!isRecord(body.usage) || !Number.isInteger(body.usage.prompt_tokens) || !Number.isInteger(body.usage.completion_tokens)) {
      throw new Error("OpenRouter response did not include actual token usage.");
    }
    const cost = typeof body.usage.cost === "number" && Number.isFinite(body.usage.cost) ? body.usage.cost : undefined;
    return {
      answer: body.choices[0].message.content,
      usage: { inputTokens: body.usage.prompt_tokens as number, outputTokens: body.usage.completion_tokens as number, ...(cost !== undefined ? { costUsd: cost } : {}) },
      modelId: typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      ...(isRecord(body.choices[0]) && typeof body.choices[0].finish_reason === "string" ? { finishReason: body.choices[0].finish_reason } : {}),
    };
  }
}

export async function requestWithTimeout(fetchImpl: typeof globalThis.fetch, url: string, init: RequestInit, timeoutMs: number, externalSignal?: AbortSignal): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  timer.unref();
  const signal = externalSignal ? AbortSignal.any([controller.signal, externalSignal]) : controller.signal;
  try { return await fetchImpl(url, { ...init, signal }); }
  catch (error) {
    if (controller.signal.aborted || externalSignal?.aborted) throw new Error("Model provider request timed out.");
    throw new Error(`Model provider request failed: ${error instanceof Error ? safeMessage(error.message) : "network error"}`);
  } finally { clearTimeout(timer); }
}

export function providerError(provider: string, status: number): Error {
  return new Error(`${provider} request failed with HTTP ${status}. Response details were omitted to protect credentials and prompt data.`);
}

function safeMessage(message: string): string { return message.replace(/https?:\/\/[^\s]+/g, "<url>").slice(0, 180); }
function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
