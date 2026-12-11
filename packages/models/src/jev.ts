import { loadProviderEnvironment } from "./env.js";
import { providerError, requestWithTimeout } from "./openrouter.js";
import type { ModelCallInput, ModelCallResult, ModelProvider, ProviderEnvironment } from "./types.js";

export interface JevOptions {
  projectRoot?: string;
  getEnvironment?: () => Promise<ProviderEnvironment>;
  fetch?: typeof globalThis.fetch;
}

/** TypeSafe System One supports typed decision primitives; this adapter maps a one-field boolean schema to Noul. */
export class JevProvider implements ModelProvider {
  readonly id = "jev";
  private readonly fetchImpl: typeof globalThis.fetch;
  constructor(private readonly options: JevOptions = {}) { this.fetchImpl = options.fetch ?? globalThis.fetch; }

  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const env = await (this.options.getEnvironment?.() ?? loadProviderEnvironment(this.options.projectRoot));
    if (!env.JEV_API_KEY) throw new Error("JEV_API_KEY is not configured.");
    const booleanQuestion = readSingleBooleanSchema(input.jsonSchema?.schema);
    const state = input.messages.map(({ role, content }) => `${role.toUpperCase()}: ${content}`).join("\n\n");
    const baseUrl = validateBaseUrl(env.JEV_BASE_URL ?? "https://api.typesafe.ai");
    const response = await requestWithTimeout(this.fetchImpl, `${baseUrl}/v1/systemone`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.JEV_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: input.model, state, questions: { answer: { type: "noul", instructions: booleanQuestion.instructions } } }),
    }, input.timeoutMs, input.signal);
    if (!response.ok) throw providerError("Jev", response.status);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !isRecord(body.answers) || !isRecord(body.answers.answer) || typeof body.answers.answer.noul !== "number" || body.answers.answer.noul < 0 || body.answers.answer.noul > 1 || !isRecord(body.usage) || !Number.isInteger(body.usage.input_tokens) || !Number.isInteger(body.usage.output_tokens)) {
      throw new Error("Jev returned an invalid System One response or omitted actual token usage.");
    }
    const selected = body.answers.answer.noul >= 0.5;
    return {
      answer: JSON.stringify({ [booleanQuestion.property]: selected }),
      usage: { inputTokens: body.usage.input_tokens as number, outputTokens: body.usage.output_tokens as number },
      modelId: typeof body.model === "string" ? body.model : input.model,
      providerId: this.id,
      decisionProbability: body.answers.answer.noul,
    };
  }
}

function readSingleBooleanSchema(schema: Record<string, unknown> | undefined): { property: string; instructions: string } {
  if (!schema || schema.type !== "object" || !isRecord(schema.properties) || Object.keys(schema.properties).length !== 1) {
    throw new Error("Jev provider supports only a JSON object schema with one required boolean property; System One is not a general JSON chat endpoint.");
  }
  const property = Object.keys(schema.properties)[0]!;
  const spec = schema.properties[property];
  if (!isRecord(spec) || spec.type !== "boolean") {
    throw new Error("Jev provider requires one boolean property.");
  }
  if (!Array.isArray(schema.required) || !schema.required.includes(property)) throw new Error("Jev provider requires the boolean property to be required.");
  const instructions = typeof spec.description === "string" ? spec.description : `Is the answer to this request yes? The returned boolean should mean: ${property}.`;
  return { property, instructions };
}

function validateBaseUrl(value: string): string {
  try {
    const url = new URL(value);
    const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
    if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
      throw new Error();
    }
    return url.origin;
  } catch {
    throw new Error("JEV_BASE_URL must be an HTTPS origin (HTTP is allowed for localhost only).");
  }
}

function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
