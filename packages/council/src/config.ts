import { readFile } from "node:fs/promises";
import { findConfigFile, readProfileSettings } from "@notched/home";
import { readPlannerThinking } from "./thinking.js";
import { isHostedKind, isProviderId, PROVIDER_IDS, PROVIDERS, type ProviderId } from "@notched/models";

/** Notched Hosted picks the model itself: settings name a kind. */
const HOSTED_KIND_ERROR = (field: string) => `${field} must be fast, balanced or strong on Notched Hosted, which picks the model itself.`;

export const COUNCIL_CONFIG_FILE = "notched.council.json";
export interface CouncilMemberConfig { id: "judge" | "pragmatist" | "visionary"; provider: ProviderId; model: string }
export interface CouncilBudgets { maxTotalTokens: number; maxCostUsd: number; maxTimeMs: number; maxOutputTokensPerCall: number }
/** The original triage form: Jev first, OpenRouter as the fallback. */
export interface CouncilTriageConfig { confidenceThreshold: number; jev: { model: string }; openrouter: { model: string } }
export interface CouncilConfig {
  schemaVersion: "notched.council/1" | "notched.council/2";
  tier: "cheap";
  budgets: CouncilBudgets;
  members: CouncilMemberConfig[];
  /** Triage in the original Jev-then-OpenRouter form. When present it wins over `triageModels`. */
  triage?: CouncilTriageConfig;
  /** Triage with any providers, tried in order (the other form of `triage` in the settings file). */
  triageModels?: CouncilTriageSettings;
  /** This machine asks its planning members to think little (see thinking.ts). Never part of a settings file. */
  thinking?: "low";
}

const MEMBERS = ["judge", "pragmatist", "visionary"] as const;

/** Every provider in @notched/models' registry; Council's runtime builds each one with createProvider. */
export const COUNCIL_RUNTIME_PROVIDERS = PROVIDER_IDS;

export interface CouncilMemberSettings { id: CouncilMemberConfig["id"]; provider: ProviderId; model: string }
/** Triage models in the order they are tried (the first is usually Jev; a normal model works but costs more). */
export interface CouncilTriageSettings { confidenceThreshold: number; models: Array<{ provider: ProviderId; model: string }> }
export interface CouncilSettings { schemaVersion: CouncilConfig["schemaVersion"]; tier: "cheap"; budgets: CouncilBudgets; members: CouncilMemberSettings[]; triage?: CouncilTriageSettings }
const MODEL_ID = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)?$/;

/**
 * Council's settings for a run. The project's own file wins and is used as it is (a team's committed choice). Otherwise
 * the machine's settings, with the running Profile's own models on top when it has any
 * (`profile-settings/<profileId>.json`, see applyCouncilProfileSettings).
 */
export async function loadCouncilConfig(projectRoot: string, options: { profileId?: string } = {}): Promise<CouncilConfig> {
  const found = findConfigFile(projectRoot, COUNCIL_CONFIG_FILE);
  if (!found) throw Object.assign(new Error(`No ${COUNCIL_CONFIG_FILE} in the project or in Notched's per-machine folder.`), { code: "ENOENT" });
  let value: unknown = JSON.parse(await readFile(found.path, "utf8"));
  const own = found.source === "machine" && options.profileId ? await readProfileSettings(options.profileId) : undefined;
  if (own?.council !== undefined) {
    const base = validateCouncilSettings(value);
    if (!base.settings) throw new Error(`Invalid ${COUNCIL_CONFIG_FILE}: ${base.errors.join(" ")}`);
    const layered = applyCouncilProfileSettings(base.settings, own.council);
    if (!layered.settings) throw new Error(`Invalid Council settings in ${own.path}: ${layered.errors.join(" ")}`);
    value = JSON.parse(councilSettingsFileText(layered.settings));
  }
  const parsed = validateCouncilConfig(value);
  if (!parsed.config) throw new Error(`Invalid ${COUNCIL_CONFIG_FILE}: ${parsed.errors.join(" ")}`);
  return (await readPlannerThinking()) === "low" ? { ...parsed.config, thinking: "low" } : parsed.config;
}

export function validateCouncilConfig(value: unknown): { config?: CouncilConfig; errors: string[] } {
  const parsed = validateCouncilSettings(value);
  if (!parsed.settings) return { errors: parsed.errors };
  const settings = parsed.settings;
  // The Jev-then-OpenRouter pair keeps its original shape, which other readers (the hook, the bench) use.
  let triage: CouncilTriageConfig | undefined;
  let triageModels: CouncilTriageSettings | undefined;
  if (settings.triage) {
    const [first, second] = settings.triage.models;
    if (settings.triage.models.length === 2 && first?.provider === "jev" && second?.provider === "openrouter") {
      triage = { confidenceThreshold: settings.triage.confidenceThreshold, jev: { model: first.model }, openrouter: { model: second.model } };
    } else {
      triageModels = { confidenceThreshold: settings.triage.confidenceThreshold, models: settings.triage.models.map((item) => ({ ...item })) };
    }
  }
  return {
    config: {
      schemaVersion: settings.schemaVersion,
      tier: "cheap",
      budgets: settings.budgets,
      members: settings.members.map((member) => ({ id: member.id, provider: member.provider, model: member.model })),
      ...(triage ? { triage } : {}),
      ...(triageModels ? { triageModels } : {}),
    },
    errors: [],
  };
}

/**
 * A Profile's own Council models over the machine's settings. The section may set `members` (all three: judge,
 * pragmatist, visionary) and `triage` ({ confidenceThreshold?, models }, or null for no quick check). Budgets stay
 * the machine's: they are about money and time, not about how a Profile works.
 */
export function applyCouncilProfileSettings(base: CouncilSettings, section: unknown): { settings?: CouncilSettings; errors: string[] } {
  if (!record(section)) return { errors: ["council must be an object."] };
  const errors: string[] = [];
  exactKeys(section, ["members", "triage"], "council", errors);
  if (section.triage !== undefined && section.triage !== null) {
    if (!record(section.triage)) errors.push("council.triage must be an object or null.");
    else exactKeys(section.triage, ["confidenceThreshold", "models"], "council.triage", errors);
  }
  if (errors.length) return { errors };
  const triage = section.triage === null ? undefined
    : section.triage !== undefined ? { confidenceThreshold: section.triage.confidenceThreshold ?? base.triage?.confidenceThreshold ?? 0.8, models: section.triage.models }
    : base.triage;
  return validateCouncilSettings({
    schemaVersion: triage ? "notched.council/2" : "notched.council/1",
    tier: "cheap",
    budgets: base.budgets,
    members: section.members ?? base.members,
    ...(triage ? { triage } : {}),
  });
}

/** The config with a different triage confidence threshold (a Profile's own), whichever form the config uses. */
export function withTriageThreshold(config: CouncilConfig, confidenceThreshold: number): CouncilConfig {
  return {
    ...config,
    ...(config.triage ? { triage: { ...config.triage, confidenceThreshold } } : {}),
    ...(config.triageModels ? { triageModels: { ...config.triageModels, confidenceThreshold } } : {}),
  };
}

/** The triage models to try, in order, whichever form the config uses. */
export function councilTriageModels(config: CouncilConfig): CouncilTriageSettings | undefined {
  if (config.triage) {
    return { confidenceThreshold: config.triage.confidenceThreshold, models: [{ provider: "jev", model: config.triage.jev.model }, { provider: "openrouter", model: config.triage.openrouter.model }] };
  }
  return config.triageModels;
}

/**
 * Which provider and model each kind a Profile can ask for means on this machine: `strong` is the configured judge,
 * `balanced` the first other member (a Profile panel's second balanced seat gets the second, see council.ts), `fast` the first triage model that can plan (not Jev, which only answers yes/no),
 * else `balanced`.
 */
export function councilModelKinds(config: CouncilConfig): Record<"strong" | "balanced" | "fast", { provider: ProviderId; model: string }> {
  const judge = config.members.find((member) => member.id === "judge") ?? config.members[0]!;
  const balanced = config.members.find((member) => member.id !== "judge") ?? judge;
  const fast = councilTriageModels(config)?.models.find((item) => item.provider !== "jev");
  const pick = (item: { provider: ProviderId; model: string }) => ({ provider: item.provider, model: item.model });
  return { strong: pick(judge), balanced: pick(balanced), fast: pick(fast ?? balanced) };
}

/** Council settings with any registry provider. Members, which plan, need a provider that returns JSON (not Jev). */
export function validateCouncilSettings(value: unknown): { settings?: CouncilSettings; errors: string[] } {
  const errors: string[] = [];
  if (!record(value)) return { errors: ["Council config must be an object."] };
  const version = value.schemaVersion;
  if (version !== "notched.council/1" && version !== "notched.council/2") errors.push("schemaVersion must be 'notched.council/1' or 'notched.council/2'.");
  exactKeys(value, version === "notched.council/2" ? ["schemaVersion", "tier", "budgets", "members", "triage"] : ["schemaVersion", "tier", "budgets", "members"], "config", errors);
  if (value.tier !== "cheap") errors.push("tier must be 'cheap'.");
  if (!record(value.budgets)) errors.push("budgets must be an object.");
  const budgets = record(value.budgets) ? value.budgets : {};
  exactKeys(budgets, ["maxTotalTokens", "maxCostUsd", "maxTimeMs", "maxOutputTokensPerCall"], "budgets", errors);
  integerRange(budgets.maxTotalTokens, 1, 100_000, "budgets.maxTotalTokens", errors);
  numberRange(budgets.maxCostUsd, 0.000001, 100, "budgets.maxCostUsd", errors);
  integerRange(budgets.maxTimeMs, 1_000, 120_000, "budgets.maxTimeMs", errors);
  integerRange(budgets.maxOutputTokensPerCall, 32, 16_384, "budgets.maxOutputTokensPerCall", errors);
  if (!Array.isArray(value.members) || value.members.length !== 3) errors.push("members must contain exactly judge, pragmatist, and visionary.");
  const members: CouncilMemberSettings[] = [];
  if (Array.isArray(value.members)) {
    const ids: string[] = [];
    for (const [index, item] of value.members.entries()) {
      const label = `members[${index}]`;
      if (!record(item)) { errors.push(`${label} must be an object.`); continue; }
      exactKeys(item, ["id", "provider", "model"], label, errors);
      if (typeof item.id !== "string" || !MEMBERS.includes(item.id as CouncilMemberConfig["id"])) errors.push(`${label}.id is not a Cheap-tier member.`);
      else ids.push(item.id);
      if (!isProviderId(item.provider)) errors.push(`${label}.provider must be one of: ${Object.keys(PROVIDERS).join(", ")}.`);
      // Earlier configs allowed jev here; it is kept valid, although Jev cannot answer the planning schema.
      if (typeof item.model !== "string" || !item.model.trim() || !MODEL_ID.test(item.model)) errors.push(`${label}.model must be a non-empty provider model ID.`);
      else if (item.provider === "hosted" && !isHostedKind(item.model)) errors.push(HOSTED_KIND_ERROR(`${label}.model`));
      if (MEMBERS.includes(item.id as CouncilMemberConfig["id"]) && isProviderId(item.provider) && typeof item.model === "string" && item.model.trim() && MODEL_ID.test(item.model)) {
        members.push({ id: item.id as CouncilMemberConfig["id"], provider: item.provider, model: item.model });
      }
    }
    if (new Set(ids).size !== 3 || MEMBERS.some((id) => !ids.includes(id))) errors.push("members must declare each Cheap-tier member exactly once.");
  }
  let triage: CouncilTriageSettings | undefined;
  if (version === "notched.council/2") {
    if (!record(value.triage)) errors.push("triage must be an object in schema version 2.");
    else if ("models" in value.triage) {
      // Any provider, tried in order: [{ provider, model }, ...] (one or two).
      exactKeys(value.triage, ["confidenceThreshold", "models"], "triage", errors);
      numberRange(value.triage.confidenceThreshold, 0.5, 1, "triage.confidenceThreshold", errors);
      const models: CouncilTriageSettings["models"] = [];
      if (!Array.isArray(value.triage.models) || value.triage.models.length < 1 || value.triage.models.length > 2) errors.push("triage.models must list one or two models.");
      else for (const [index, item] of value.triage.models.entries()) {
        const label = `triage.models[${index}]`;
        if (!record(item)) { errors.push(`${label} must be an object.`); continue; }
        exactKeys(item, ["provider", "model"], label, errors);
        if (!isProviderId(item.provider)) errors.push(`${label}.provider must be one of: ${Object.keys(PROVIDERS).join(", ")}.`);
        if (typeof item.model !== "string" || !item.model.trim() || !MODEL_ID.test(item.model)) errors.push(`${label}.model must be a non-empty provider model ID.`);
        else if (item.provider === "hosted" && !isHostedKind(item.model)) errors.push(HOSTED_KIND_ERROR(`${label}.model`));
        if (isProviderId(item.provider) && typeof item.model === "string" && MODEL_ID.test(item.model)) models.push({ provider: item.provider, model: item.model });
      }
      if (typeof value.triage.confidenceThreshold === "number" && models.length === (Array.isArray(value.triage.models) ? value.triage.models.length : -1)) {
        triage = { confidenceThreshold: value.triage.confidenceThreshold, models };
      }
    } else {
      // The original form: Jev first, OpenRouter as the fallback.
      exactKeys(value.triage, ["confidenceThreshold", "jev", "openrouter"], "triage", errors);
      numberRange(value.triage.confidenceThreshold, 0.5, 1, "triage.confidenceThreshold", errors);
      const jev = parseTriageModel(value.triage.jev, "triage.jev", errors);
      const openrouter = parseTriageModel(value.triage.openrouter, "triage.openrouter", errors);
      if (jev && openrouter && typeof value.triage.confidenceThreshold === "number") {
        triage = { confidenceThreshold: value.triage.confidenceThreshold, models: [{ provider: "jev", model: jev.model }, { provider: "openrouter", model: openrouter.model }] };
      }
    }
  }
  if (errors.length) return { errors };
  return { settings: { schemaVersion: version as CouncilConfig["schemaVersion"], tier: "cheap", budgets: budgets as unknown as CouncilBudgets, members, ...(triage ? { triage } : {}) }, errors };
}

/** The file text for settings, in the original triage form when it fits (so older readers keep working). */
export function councilSettingsFileText(settings: CouncilSettings): string {
  const triage = settings.triage
    ? settings.triage.models.length === 2 && settings.triage.models[0]!.provider === "jev" && settings.triage.models[1]!.provider === "openrouter"
      ? { confidenceThreshold: settings.triage.confidenceThreshold, jev: { model: settings.triage.models[0]!.model }, openrouter: { model: settings.triage.models[1]!.model } }
      : { confidenceThreshold: settings.triage.confidenceThreshold, models: settings.triage.models }
    : undefined;
  const value = { schemaVersion: triage ? "notched.council/2" : settings.schemaVersion, tier: "cheap", budgets: settings.budgets, members: settings.members, ...(triage ? { triage } : {}) };
  return `${JSON.stringify(value, null, 2)}\n`;
}

function parseTriageModel(value: unknown, path: string, errors: string[]): { model: string } | undefined {
  if (!record(value)) { errors.push(`${path} must be an object.`); return undefined; }
  exactKeys(value, ["model"], path, errors);
  if (typeof value.model !== "string" || !value.model.trim() || !MODEL_ID.test(value.model)) { errors.push(`${path}.model must be a non-empty provider model ID.`); return undefined; }
  return { model: value.model };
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
