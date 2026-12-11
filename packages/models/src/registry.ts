import { AnthropicProvider } from "./anthropic.js";
import { HOSTED_DEFAULT_URL, HostedProvider } from "./hosted.js";
import { JevProvider } from "./jev.js";
import { OpenAICompatibleProvider } from "./openaiCompatible.js";
import { OpenRouterProvider } from "./openrouter.js";
import type { ModelProvider, ProviderEnvironment } from "./types.js";

/**
 * Every model provider Notched can call with the user's own key. Council, Supervisor, and triage name one of these
 * ids in their settings. `structured` says whether the provider can answer the general JSON schemas Council and
 * Supervisor use (Jev answers only typed yes/no decisions, so it is for triage). `reportsCost` is true only where the
 * provider itself returns the cost of a call; elsewhere Notched shows tokens and "cost not reported". `hosted` is
 * Notched Hosted: not the user's own key but a plan; its "models" are kinds (fast, balanced, strong) and its calls
 * report a share of the plan's allowance instead of tokens or cost (`plan: true`).
 */
export const PROVIDER_IDS = ["openrouter", "openai", "anthropic", "google", "jev", "custom", "hosted"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  keyVariable: keyof ProviderEnvironment;
  /** Extra setting a provider needs besides the key (the custom provider's base URL). */
  extraVariables: (keyof ProviderEnvironment)[];
  keyRequired: boolean;
  structured: boolean;
  reportsCost: boolean;
  /** A plan (Notched Hosted), not the user's own key: no tokens or money per call, a share of an allowance instead. */
  plan?: true;
  note: string;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  openrouter: { id: "openrouter", name: "OpenRouter", keyVariable: "OPENROUTER_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: true, note: "Many models through one key; reports the cost of each call." },
  openai: { id: "openai", name: "OpenAI", keyVariable: "OPENAI_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: false, note: "OpenAI's own API." },
  anthropic: { id: "anthropic", name: "Anthropic", keyVariable: "ANTHROPIC_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: false, note: "Anthropic's own API." },
  google: { id: "google", name: "Google Gemini", keyVariable: "GEMINI_API_KEY", extraVariables: [], keyRequired: true, structured: true, reportsCost: false, note: "Gemini through its OpenAI-compatible endpoint." },
  jev: { id: "jev", name: "Jev", keyVariable: "JEV_API_KEY", extraVariables: ["JEV_BASE_URL"], keyRequired: true, structured: false, reportsCost: false, note: "Fast, cheap yes/no decisions. Recommended for triage; cannot plan or review." },
  custom: { id: "custom", name: "Custom (OpenAI-compatible)", keyVariable: "NOTCHED_CUSTOM_API_KEY", extraVariables: ["NOTCHED_CUSTOM_BASE_URL"], keyRequired: false, structured: true, reportsCost: false, note: "Any OpenAI-compatible address, such as a model running on this machine. The key is optional." },
  hosted: { id: "hosted", name: "Notched Hosted", keyVariable: "NOTCHED_HOSTED_TOKEN", extraVariables: ["NOTCHED_HOSTED_URL"], keyRequired: true, structured: true, reportsCost: false, plan: true, note: "Notched's own service: no model key of your own; calls use your plan's allowance. Models are kinds: fast, balanced, strong." },
};

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDER_IDS as readonly string[]).includes(value);
}

/** Every environment variable a provider may need, in registry order. */
export const PROVIDER_SETTING_NAMES = [
  ...new Set(PROVIDER_IDS.flatMap((id) => [PROVIDERS[id].keyVariable, ...PROVIDERS[id].extraVariables])),
] as (keyof ProviderEnvironment)[];

export interface CreateProviderOptions {
  projectRoot?: string;
  getEnvironment?: () => Promise<ProviderEnvironment>;
  fetch?: typeof globalThis.fetch;
}

/** The provider for an id, reading its key at call time from the same places as every other Notched model call. */
export function createProvider(id: ProviderId, options: CreateProviderOptions = {}): ModelProvider {
  const shared = { ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}), ...(options.getEnvironment ? { getEnvironment: options.getEnvironment } : {}), ...(options.fetch ? { fetch: options.fetch } : {}) };
  switch (id) {
    case "openrouter": return new OpenRouterProvider(shared);
    case "jev": return new JevProvider(shared);
    case "anthropic": return new AnthropicProvider(shared);
    case "openai": return new OpenAICompatibleProvider({ ...shared, id, displayName: "OpenAI", baseUrl: "https://api.openai.com/v1", keyVariable: "OPENAI_API_KEY", keyRequired: true, structuredOutput: "json_schema" });
    case "google": return new OpenAICompatibleProvider({ ...shared, id, displayName: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyVariable: "GEMINI_API_KEY", keyRequired: true, structuredOutput: "json_schema" });
    case "custom": return new OpenAICompatibleProvider({ ...shared, id, displayName: "Custom provider", baseUrlVariable: "NOTCHED_CUSTOM_BASE_URL", keyVariable: "NOTCHED_CUSTOM_API_KEY", keyRequired: false, structuredOutput: "prompt" });
    case "hosted": return new HostedProvider(shared);
  }
}

/**
 * Where a Profile's preferred model can run with the keys here, or undefined: then the user's own model for that step
 * is used and the record says so. A preference is never forced on a provider that cannot serve it.
 *
 * - `provider/model` with a provider from the registry: that provider when its key is here (an OpenRouter-style
 *   Anthropic name such as `claude-haiku-5.5` becomes Anthropic's `claude-haiku-5-5`), else OpenRouter with the full id.
 * - `vendor/model` with any other vendor: OpenRouter, which names models that way.
 * - a bare model name: the step's own provider (`own`), whose names it is taken to use.
 *
 * Notched Hosted is never a target here: the client never sends it a model. Hosted picks the Profile's model itself
 * from the Profile step the client names (`profileStep` on the call); its answer says whether it did (`hostedModelFrom`).
 */
export function reachPreferredModel(prefer: string, env: ProviderEnvironment, own: ProviderId): { provider: ProviderId; model: string } | undefined {
  const usable = (id: ProviderId) => PROVIDERS[id].structured && !PROVIDERS[id].plan && providerReady(id, env);
  const slash = prefer.indexOf("/");
  if (slash <= 0) return usable(own) ? { provider: own, model: prefer } : undefined;
  const prefix = prefer.slice(0, slash);
  const rest = prefer.slice(slash + 1);
  if (isProviderId(prefix)) {
    if (usable(prefix)) return { provider: prefix, model: prefix === "anthropic" ? rest.replace(/(\d)\.(\d)/g, "$1-$2") : rest };
    if (prefix === "openrouter" || prefix === "custom" || prefix === "jev" || prefix === "hosted") return undefined;
  }
  return usable("openrouter") ? { provider: "openrouter", model: prefer } : undefined;
}

/** Whether the settings a provider needs are present (the key, or for custom the base URL). Never returns values. */
export function providerReady(id: ProviderId, env: ProviderEnvironment): boolean {
  const info = PROVIDERS[id];
  if (info.keyRequired && !env[info.keyVariable]) return false;
  // Optional extras: Jev has a default address; Hosted will once its public address exists.
  return info.extraVariables.every((name) => name === "JEV_BASE_URL" || (name === "NOTCHED_HOSTED_URL" && HOSTED_DEFAULT_URL !== undefined) || Boolean(env[name]));
}
