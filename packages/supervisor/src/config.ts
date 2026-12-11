import { readFile } from "node:fs/promises";
import { findConfigFile, readProfileSettings } from "@notched/home";
import { isHostedKind, isProviderId, PROVIDERS, reachPreferredModel, type ProviderEnvironment, type ProviderId } from "@notched/models";

export const SUPERVISOR_CONFIG_FILE = "notched.supervisor.json";

export interface SupervisorConfig {
  schemaVersion: "notched.supervisor/1";
  /** Any provider that can answer a general JSON schema (not Jev, which answers yes/no only). */
  provider: ProviderId;
  model: string;
  /**
   * Optional: which model (same provider) a Profile gets when it asks for a kind. A kind not set here uses `model`.
   * Council maps kinds from its own settings.
   */
  kinds?: Partial<Record<ModelKind, string>>;
  budgets: { maxTotalTokens: number; maxCostUsd: number; maxTimeMs: number; maxOutputTokens: number };
  maxDiffChars: number;
}

export type ModelKind = "fast" | "balanced" | "strong";
const MODEL_KINDS: readonly ModelKind[] = ["fast", "balanced", "strong"];

/**
 * The model for a Profile block's model choice: its preferred model, else the model set for its kind, else the
 * Supervisor's own model. Says which rule picked it, for the record.
 */
/**
 * The provider and model a step uses: the Profile's preferred model when the keys here can reach it (never forced on a
 * provider that cannot serve it; `fellBack` says it was not reachable), else what the settings mean by the step's kind,
 * else Supervisor's own model.
 */
export function supervisorModelFor(config: SupervisorConfig, choice: { kind?: string; prefer?: string } | undefined, env: ProviderEnvironment): { provider: ProviderId; model: string; why: "preferred" | "kind" | "default"; fellBack?: true } {
  const reached = choice?.prefer ? reachPreferredModel(choice.prefer, env, config.provider) : undefined;
  if (reached) return { ...reached, why: "preferred" };
  const fellBack = choice?.prefer ? { fellBack: true as const } : {};
  const kind = MODEL_KINDS.find((item) => item === choice?.kind);
  const forKind = kind ? config.kinds?.[kind] : undefined;
  return forKind ? { provider: config.provider, model: forKind, why: "kind", ...fellBack } : { provider: config.provider, model: config.model, why: "default", ...fellBack };
}

const MODEL_ID = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)?$/;

/**
 * Supervisor's settings for a run. The project's own file wins and is used as it is (a team's committed choice).
 * Otherwise the machine's settings, with the running Profile's own models on top when it has any
 * (`profile-settings/<profileId>.json`, see applySupervisorProfileSettings).
 */
export async function loadSupervisorConfig(projectRoot: string, options: { profileId?: string } = {}): Promise<SupervisorConfig> {
  const found = findConfigFile(projectRoot, SUPERVISOR_CONFIG_FILE);
  if (!found) throw Object.assign(new Error(`No ${SUPERVISOR_CONFIG_FILE} in the project or in Notched's per-machine folder.`), { code: "ENOENT" });
  const value: unknown = JSON.parse(await readFile(found.path, "utf8"));
  const result = validateSupervisorConfig(value);
  if (!result.config) throw new Error("Supervisor configuration is invalid.");
  const own = found.source === "machine" && options.profileId ? await readProfileSettings(options.profileId) : undefined;
  if (own?.supervisor === undefined) return result.config;
  const layered = applySupervisorProfileSettings(result.config, own.supervisor);
  if (!layered.config) throw new Error(`Invalid Supervisor settings in ${own.path}: ${layered.errors.join(" ")}`);
  return layered.config;
}

/**
 * A Profile's own Supervisor models over the machine's settings: `provider` with `model`, or `model` alone (same
 * provider), and `kinds`. A new provider drops the machine's kinds unless the section sets its own, since kinds name
 * that provider's models. Budgets and the diff limit stay the machine's.
 */
export function applySupervisorProfileSettings(base: SupervisorConfig, section: unknown): { config?: SupervisorConfig; errors: string[] } {
  if (!record(section)) return { errors: ["supervisor must be an object."] };
  const errors: string[] = [];
  exactKeys(section, ["provider", "model", "kinds"], "supervisor", errors);
  if (section.provider !== undefined && section.model === undefined) errors.push("supervisor.model is required when supervisor.provider is set.");
  if (errors.length) return { errors };
  const newProvider = section.provider !== undefined && section.provider !== base.provider;
  const kinds = section.kinds !== undefined ? section.kinds : newProvider ? undefined : base.kinds;
  const { kinds: _dropped, ...rest } = base;
  return validateSupervisorConfig({
    ...rest,
    provider: section.provider ?? base.provider,
    model: section.model ?? base.model,
    ...(kinds !== undefined ? { kinds } : {}),
  });
}

export function validateSupervisorConfig(value: unknown): { config?: SupervisorConfig; errors: string[] } {
  const errors: string[] = [];
  if (!record(value)) return { errors: ["config must be an object"] };
  exactKeys(value, ["schemaVersion", "provider", "model", "kinds", "budgets", "maxDiffChars"], "config", errors);
  if (value.kinds !== undefined) {
    if (!record(value.kinds)) errors.push("kinds must be an object of fast, balanced, and strong model IDs.");
    else {
      exactKeys(value.kinds, [...MODEL_KINDS], "kinds", errors);
      for (const [kind, model] of Object.entries(value.kinds)) if (typeof model !== "string" || !MODEL_ID.test(model)) errors.push(`kinds.${kind} must be a provider model ID.`);
    }
  }
  if (value.schemaVersion !== "notched.supervisor/1") errors.push("schemaVersion must be 'notched.supervisor/1'.");
  if (!isProviderId(value.provider)) errors.push(`provider must be one of: ${Object.keys(PROVIDERS).join(", ")}.`);
  else if (!PROVIDERS[value.provider].structured) errors.push(`provider '${value.provider}' answers yes/no only and cannot return Supervisor's findings; choose a provider that returns JSON.`);
  if (typeof value.model !== "string" || !value.model.trim() || !MODEL_ID.test(value.model)) errors.push("model must be a non-empty provider model ID.");
  else if (value.provider === "hosted" && !isHostedKind(value.model)) errors.push("model must be fast, balanced or strong on Notched Hosted, which picks the model itself.");
  if (value.provider === "hosted" && record(value.kinds) && Object.values(value.kinds).some((model) => !isHostedKind(model))) errors.push("kinds must name fast, balanced or strong on Notched Hosted.");
  if (!record(value.budgets)) errors.push("budgets must be an object.");
  const budgets = record(value.budgets) ? value.budgets : {};
  exactKeys(budgets, ["maxTotalTokens", "maxCostUsd", "maxTimeMs", "maxOutputTokens"], "budgets", errors);
  integerRange(budgets.maxTotalTokens, 1, 100_000, "budgets.maxTotalTokens", errors);
  numberRange(budgets.maxCostUsd, 0.000001, 100, "budgets.maxCostUsd", errors);
  integerRange(budgets.maxTimeMs, 1_000, 120_000, "budgets.maxTimeMs", errors);
  integerRange(budgets.maxOutputTokens, 32, 16_384, "budgets.maxOutputTokens", errors);
  integerRange(value.maxDiffChars, 1_000, 200_000, "maxDiffChars", errors);
  if (errors.length) return { errors };
  return { config: {
    schemaVersion: "notched.supervisor/1", provider: value.provider as ProviderId, model: value.model as string,
    ...(record(value.kinds) && Object.keys(value.kinds).length > 0 ? { kinds: { ...value.kinds } as Partial<Record<ModelKind, string>> } : {}),
    budgets: budgets as unknown as SupervisorConfig["budgets"], maxDiffChars: value.maxDiffChars as number,
  }, errors };
}

function exactKeys(object: Record<string, unknown>, allowed: string[], path: string, errors: string[]): void {
  for (const key of Object.keys(object)) if (!allowed.includes(key)) errors.push(`${path}.${key} is not permitted.`);
}
function record(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function integerRange(value: unknown, min: number, max: number, field: string, errors: string[]): void {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) errors.push(`${field} must be an integer from ${min} to ${max}.`);
}
function numberRange(value: unknown, min: number, max: number, field: string, errors: string[]): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) errors.push(`${field} must be a number from ${min} to ${max}.`);
}
