export type ModelRole = "system" | "user" | "assistant";

export interface ModelMessage { role: ModelRole; content: string }

export interface ModelCallInput {
  model: string;
  messages: ModelMessage[];
  jsonSchema?: { name: string; schema: Record<string, unknown>; strict?: boolean };
  maxOutputTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Ask the model to think little before it answers. OpenRouter passes it on; other providers ignore it. */
  thinking?: "low";
  /** Which Notched step is calling. Notched Hosted requires it (for its usage report); other providers ignore it. */
  purpose?: "triage" | "council-member" | "council-judge" | "supervisor-review" | "supervisor-look" | "evaluator";
  /**
   * The Profile step this call serves. Notched Hosted uses it to pick the Profile's model for that step (the client
   * still never sends a model id); other providers ignore it.
   */
  profileStep?: { profileId: string; version: string; step: string };
}

export interface ModelCallResult {
  answer: string;
  /**
   * Own-key providers report tokens (and some the cost). Notched Hosted reports neither: only `allowanceShare`, this
   * call's share of the plan's period allowance (0 to 1), which is not money and is never turned into money.
   */
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number; allowanceShare?: number };
  modelId: string;
  providerId: string;
  /** Probability for a typed binary decision when the provider exposes one (Jev Noul). */
  decisionProbability?: number;
  finishReason?: string;
  /** Notched Hosted only: whether it used the model the Profile step names ("profile") or its default for the kind ("kind"). */
  hostedModelFrom?: "profile" | "kind";
}

export interface ModelProvider {
  readonly id: string;
  complete(input: ModelCallInput): Promise<ModelCallResult>;
}

/** Provider settings by their environment variable name. Values are secrets: never log or serialize them. */
export interface ProviderEnvironment {
  OPENROUTER_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  JEV_API_KEY?: string;
  JEV_BASE_URL?: string;
  NOTCHED_CUSTOM_API_KEY?: string;
  NOTCHED_CUSTOM_BASE_URL?: string;
  NOTCHED_HOSTED_TOKEN?: string;
  NOTCHED_HOSTED_URL?: string;
}

/**
 * Whether a call's usage is what its provider must report: for a plan (Notched Hosted), a share of the allowance;
 * for every own-key provider, whole input and output token counts, and a cost only when it is a real amount.
 */
export function validCallUsage(usage: ModelCallResult["usage"], providerId: string): boolean {
  const share = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (providerId === "hosted") return share(usage.allowanceShare) && usage.inputTokens === undefined && usage.outputTokens === undefined && usage.costUsd === undefined;
  const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0;
  return count(usage.inputTokens) && count(usage.outputTokens) && (usage.costUsd === undefined || share(usage.costUsd)) && usage.allowanceShare === undefined;
}

/** Tokens a call reported, 0 for a plan call that reports none (its size is the plan's business, not a token count). */
export function reportedTokens(usage: { inputTokens?: number; outputTokens?: number }): { input: number; output: number } {
  return { input: usage.inputTokens ?? 0, output: usage.outputTokens ?? 0 };
}
