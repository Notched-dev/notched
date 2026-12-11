import { loadProviderEnvironment } from "./env.js";
import { providerError, requestWithTimeout } from "./openrouter.js";
import type { ModelCallInput, ModelCallResult, ModelMessage, ModelProvider, ProviderEnvironment } from "./types.js";

/**
 * Any provider that speaks the OpenAI chat-completions format: OpenAI itself, Google Gemini's OpenAI-compatible
 * endpoint, and a custom base URL (a local model server, or another gateway). The key is read from one named
 * variable at call time and never logged.
 *
 * Structured output: `json_schema` sends the schema natively; `prompt` (for servers that may not support it) asks
 * for JSON in the instructions. In both modes a JSON answer wrapped in prose or code fences is reduced to the JSON
 * object; callers still validate it against their schema.
 */
export interface OpenAICompatibleOptions {
  id: string;
  displayName: string;
  /** Fixed base URL, or the name of an environment variable that holds it (custom). */
  baseUrl?: string;
  baseUrlVariable?: keyof ProviderEnvironment;
  keyVariable: keyof ProviderEnvironment;
  /** A local server may need no key. */
  keyRequired: boolean;
  structuredOutput: "json_schema" | "prompt";
  projectRoot?: string;
  getEnvironment?: () => Promise<ProviderEnvironment>;
  fetch?: typeof globalThis.fetch;
}

export class OpenAICompatibleProvider implements ModelProvider {
  readonly id: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  constructor(private readonly options: OpenAICompatibleOptions) {
    this.id = options.id;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    const key = env[this.options.keyVariable];
    if (this.options.keyRequired && !key) throw new Error(`${String(this.options.keyVariable)} is not configured.`);
    const baseUrl = this.resolveBaseUrl(env);
    const messages = this.options.structuredOutput === "prompt" && input.jsonSchema ? withJsonInstruction(input.messages, input.jsonSchema.schema) : input.messages;
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), "Content-Type": "application/json" },
      body: JSON.stringify({
        model: input.model,
        messages,
        max_tokens: input.maxOutputTokens,
        ...(input.jsonSchema && this.options.structuredOutput === "json_schema"
          ? { response_format: { type: "json_schema", json_schema: { name: input.jsonSchema.name, strict: input.jsonSchema.strict ?? true, schema: input.jsonSchema.schema } } }
          : {}),
      }),
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError(this.options.displayName, response.status);
    const body: unknown = await response.json().catch(() => null);
    const choice = isRecord(body) && Array.isArray(body.choices) && isRecord(body.choices[0]) ? body.choices[0] : undefined;
    if (!choice || !isRecord(choice.message) || typeof choice.message.content !== "string") {
      throw new Error(`${this.options.displayName} returned an invalid completion response.`);
    }
    const usage = isRecord(body) ? body.usage : undefined;
    if (!isRecord(usage) || !Number.isInteger(usage.prompt_tokens) || !Number.isInteger(usage.completion_tokens)) {
      throw new Error(`${this.options.displayName} response did not include actual token usage.`);
    }
    // These providers do not return a cost; Notched reports usage without inventing one.
    return {
      answer: input.jsonSchema ? jsonAnswer(choice.message.content) : choice.message.content,
      usage: { inputTokens: usage.prompt_tokens as number, outputTokens: usage.completion_tokens as number },
      modelId: isRecord(body) && typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      ...(typeof choice.finish_reason === "string" ? { finishReason: choice.finish_reason } : {}),
    };
  }

  private resolveBaseUrl(env: ProviderEnvironment): string {
    const raw = this.options.baseUrl ?? (this.options.baseUrlVariable ? env[this.options.baseUrlVariable] : undefined);
    if (!raw) throw new Error(`${String(this.options.baseUrlVariable ?? "base URL")} is not configured.`);
    return validateBaseUrl(raw, String(this.options.baseUrlVariable ?? this.options.displayName));
  }
}

/** HTTPS anywhere; plain HTTP only for this machine (a local model server). No credentials or query in the URL. */
export function validateBaseUrl(value: string, label: string): string {
  try {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash) throw new Error();
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    throw new Error(`${label} must be an HTTPS URL (HTTP is allowed for localhost only), without credentials or a query.`);
  }
}

/** Adds an instruction to answer with JSON matching the schema (for providers without native structured output). */
export function withJsonInstruction(messages: ModelMessage[], schema: Record<string, unknown>): ModelMessage[] {
  const instruction = `Answer with only one JSON object that matches this JSON Schema. No prose, no code fences.\n${JSON.stringify(schema)}`;
  return [{ role: "system", content: instruction }, ...messages];
}

/** The JSON object in an answer: the answer itself when it parses, otherwise the first balanced {...} inside it. */
export function jsonAnswer(text: string): string {
  const trimmed = text.trim();
  if (parses(trimmed)) return trimmed;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1]?.trim();
  if (fenced && parses(fenced)) return fenced;
  const start = trimmed.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    for (let index = start; index < trimmed.length; index += 1) {
      const char = trimmed[index];
      if (inString) {
        if (char === "\\") index += 1;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          const candidate = trimmed.slice(start, index + 1);
          if (parses(candidate)) return candidate;
          break;
        }
      }
    }
  }
  return trimmed;
}

function parses(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
