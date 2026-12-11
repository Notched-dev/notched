import { loadProviderEnvironment } from "./env.js";
import { jsonAnswer, withJsonInstruction } from "./openaiCompatible.js";
import { providerError, requestWithTimeout } from "./openrouter.js";
import type { ModelCallInput, ModelCallResult, ModelProvider, ProviderEnvironment } from "./types.js";

export interface AnthropicOptions {
  projectRoot?: string;
  getEnvironment?: () => Promise<ProviderEnvironment>;
  fetch?: typeof globalThis.fetch;
  baseUrl?: string;
}

/**
 * Anthropic's Messages API with the user's own key. System messages go in the `system` field. Structured output is
 * requested in the instructions and the JSON object is taken from the answer; callers validate it. Anthropic does
 * not return a cost, so none is reported.
 */
export class AnthropicProvider implements ModelProvider {
  readonly id = "anthropic";
  private readonly fetchImpl: typeof globalThis.fetch;
  constructor(private readonly options: AnthropicOptions = {}) { this.fetchImpl = options.fetch ?? globalThis.fetch; }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not configured.");
    const messages = input.jsonSchema ? withJsonInstruction(input.messages, input.jsonSchema.schema) : input.messages;
    const system = messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
    const turns = messages.filter((message) => message.role !== "system").map(({ role, content }) => ({ role, content }));
    const response = await requestWithTimeout(this.fetchImpl, `${this.options.baseUrl ?? "https://api.anthropic.com"}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: input.model, max_tokens: input.maxOutputTokens, ...(system ? { system } : {}), messages: turns }),
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError("Anthropic", response.status);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !Array.isArray(body.content)) throw new Error("Anthropic returned an invalid message response.");
    const text = body.content.filter((part: unknown) => isRecord(part) && part.type === "text" && typeof part.text === "string").map((part: any) => part.text as string).join("");
    if (!isRecord(body.usage) || !Number.isInteger(body.usage.input_tokens) || !Number.isInteger(body.usage.output_tokens)) {
      throw new Error("Anthropic response did not include actual token usage.");
    }
    return {
      answer: input.jsonSchema ? jsonAnswer(text) : text,
      usage: { inputTokens: body.usage.input_tokens as number, outputTokens: body.usage.output_tokens as number },
      modelId: typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      ...(typeof body.stop_reason === "string" ? { finishReason: body.stop_reason } : {}),
    };
  }
}

function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
