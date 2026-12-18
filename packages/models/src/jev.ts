import { loadProviderEnvironment } from "./env.js";
import { providerError, requestWithTimeout } from "./openrouter.js";
import { HostedProvider } from "./hosted.js";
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

export interface JevDecisionsInput {
  model: string;
  /** What every question is asked about. Sent as it is: an object is fine and lets questions point at parts of it. */
  state: unknown;
  /** Question id → the full yes/no question (ids are not sent to the model as meaning, so each question stands alone). */
  questions: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** What the questions are for, when they go through Notched Hosted (its metering role). Default supervisor-look. */
  role?: "triage" | "supervisor-look" | "evaluator";
}

export interface JevDecisionsResult {
  /** Question id → probability of yes, from 0 to 1. */
  probabilities: Record<string, number>;
  /** Tokens with the user's own Jev key; Hosted reports only the call's share of the plan's allowance. */
  usage: { inputTokens?: number; outputTokens?: number; allowanceShare?: number };
  /** "hosted" when Notched Hosted's Jev answered (no Jev key of the user's own). */
  via?: "hosted";
  /** The versioned model that answered (System One may answer an alias with a newer version). */
  modelId: string;
}

/**
 * Several yes/no questions about one state in a single System One call (its `questions` map; each answer is a Noul
 * probability). The questions are independent; System One bills input tokens only, so sharing the state is cheap.
 */
/** Whether Jev can answer here: the user's own Jev key, or a Notched Hosted sign-in (Hosted may still say it has none). */
export function jevAvailable(env: ProviderEnvironment): boolean {
  return Boolean(env.JEV_API_KEY) || Boolean(env.NOTCHED_HOSTED_TOKEN);
}

export async function jevDecisions(input: JevDecisionsInput, options: JevOptions = {}): Promise<JevDecisionsResult> {
  const ids = Object.keys(input.questions);
  if (ids.length === 0) throw new Error("Jev needs at least one question.");
  const env = await (options.getEnvironment?.() ?? loadProviderEnvironment(options.projectRoot));
  if (!env.JEV_API_KEY && env.NOTCHED_HOSTED_TOKEN) {
    // Signed in to Notched Hosted without a Jev key of one's own: Hosted's Jev answers, from the plan's allowance.
    const hosted = new HostedProvider({ ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}), getEnvironment: async () => env, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const answer = await hosted.decide({ role: input.role ?? "supervisor-look", state: input.state, questions: input.questions, timeoutMs: input.timeoutMs, ...(input.signal ? { signal: input.signal } : {}) });
    return { probabilities: answer.probabilities, usage: { allowanceShare: answer.allowanceShare }, modelId: "jev (Notched Hosted)", via: "hosted" };
  }
  if (!env.JEV_API_KEY) throw new Error("JEV_API_KEY is not configured.");
  const baseUrl = validateBaseUrl(env.JEV_BASE_URL ?? "https://api.typesafe.ai");
  const questions = Object.fromEntries(ids.map((id) => [id, { type: "noul", instructions: input.questions[id] }]));
  const response = await requestWithTimeout(options.fetch ?? globalThis.fetch, `${baseUrl}/v1/systemone`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.JEV_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: input.model, state: input.state, questions }),
  }, input.timeoutMs, input.signal);
  if (!response.ok) throw providerError("Jev", response.status);
  const body: unknown = await response.json().catch(() => null);
  if (!isRecord(body) || !isRecord(body.answers) || !isRecord(body.usage) || !Number.isInteger(body.usage.input_tokens) || !Number.isInteger(body.usage.output_tokens)) {
    throw new Error("Jev returned an invalid System One response or omitted actual token usage.");
  }
  const probabilities: Record<string, number> = {};
  for (const id of ids) {
    const answer = body.answers[id];
    if (!isRecord(answer) || typeof answer.noul !== "number" || answer.noul < 0 || answer.noul > 1) throw new Error(`Jev gave no valid answer to question '${id}'.`);
    probabilities[id] = answer.noul;
  }
  return {
    probabilities,
    usage: { inputTokens: body.usage.input_tokens as number, outputTokens: body.usage.output_tokens as number },
    modelId: typeof body.model === "string" ? body.model : input.model,
  };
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
