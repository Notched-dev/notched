import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome } from "@notched/home";
import { loadProviderEnvironment, providerReady, PROVIDERS, type ProviderId } from "@notched/models";

/**
 * Models that follow the user's keys. With only an Anthropic key, say, Council and Supervisor get an Anthropic model
 * instead of OpenRouter settings that cannot run. Notched writes the machine's `notched.council.json` and
 * `notched.supervisor.json` itself and remembers what it wrote (`notched.models-auto.json`, hashes only). It changes
 * them again only while they are exactly as it wrote them: once the user edits either file, both are the user's and
 * are never touched. The plugin's settings can also turn this off. Project files are never written.
 *
 * The models are picks for now (cheap, JSON-capable, about the price of the OpenRouter default), not measured choices.
 */
export const AUTO_MODELS_FILE = "notched.models-auto.json";
export const AUTO_MODELS_SCHEMA = "notched.models-auto/1";

/**
 * The first provider in this order with a key is used. Notched Hosted comes last: an own key keeps winning, since it is
 * the user's own money and choice. On Hosted the settings name kinds (the judge `strong`, the other members and
 * Supervisor `balanced`, triage `fast`), and the service picks the models.
 */
export const AUTO_MODEL_PROVIDERS: ReadonlyArray<{ provider: ProviderId; model: string }> = [
  { provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
  { provider: "anthropic", model: "claude-haiku-5-5" },
  { provider: "openai", model: "gpt-6-luna" },
  { provider: "google", model: "gemini-3.1-flash-lite" },
  { provider: "hosted", model: "balanced" },
];
const HOSTED_KINDS = { strong: "strong", balanced: "balanced", fast: "fast" } as const;
/** Jev answers the quick yes/no check first when its key is here. */
export const AUTO_JEV_MODEL = "jev-latest";

const COUNCIL_FILE = "notched.council.json";
const SUPERVISOR_FILE = "notched.supervisor.json";
const COUNCIL_BUDGETS = { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 };
const SUPERVISOR_BUDGETS = { maxTotalTokens: 12000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 2000 };

export interface AutoModelsRecord {
  schema: typeof AUTO_MODELS_SCHEMA;
  provider: ProviderId;
  model: string;
  jev: boolean;
  /** sha256 of each file as Notched wrote it. */
  council: string;
  supervisor: string;
  at: string;
}

export type AutoModelsState =
  | { state: "auto"; provider: ProviderId; model: string; jev: boolean }
  /** The files are the user's: written by hand, by `notched install`, or edited after Notched wrote them. */
  | { state: "own" }
  | { state: "none" };

/** Whose the machine's model settings are now. */
export async function autoModelsState(environment: NodeJS.ProcessEnv = process.env): Promise<AutoModelsState> {
  const home = notchedHome(environment);
  const [council, supervisor, record] = await Promise.all([readText(join(home, COUNCIL_FILE)), readText(join(home, SUPERVISOR_FILE)), readRecord(home)]);
  if (council === undefined && supervisor === undefined) return { state: "none" };
  if (record && council !== undefined && supervisor !== undefined && sha(council) === record.council && sha(supervisor) === record.supervisor) {
    return { state: "auto", provider: record.provider, model: record.model, jev: record.jev };
  }
  return { state: "own" };
}

/**
 * Writes the machine's Council and Supervisor settings for the first provider here with a key, when they are missing
 * or still exactly as Notched last wrote them and the keys changed since. Without any key it writes the OpenRouter
 * settings, which start working when an OpenRouter key arrives (and switch when another provider's key does).
 * `templateRoot` holds shipped settings whose budgets are reused. Returns what it did.
 */
export async function applyAutoModels(options: { environment?: NodeJS.ProcessEnv; projectRoot?: string; templateRoot?: string; now?: Date } = {}): Promise<{ state: "written" | "kept" | "own"; provider?: ProviderId }> {
  const environment = options.environment ?? process.env;
  const home = notchedHome(environment);
  const before = await autoModelsState(environment);
  if (before.state === "own") return { state: "own" };
  const councilPath = join(home, COUNCIL_FILE);
  const supervisorPath = join(home, SUPERVISOR_FILE);
  // One file there and the other missing, without Notched's record: the user's start, so leave both to them.
  if (before.state === "none" && ((await readText(councilPath)) !== undefined || (await readText(supervisorPath)) !== undefined)) return { state: "own" };

  const env = await loadProviderEnvironment(options.projectRoot, environment);
  const choice = AUTO_MODEL_PROVIDERS.find((item) => providerReady(item.provider, env)) ?? AUTO_MODEL_PROVIDERS[0]!;
  const jev = providerReady("jev", env);
  if (before.state === "auto" && before.provider === choice.provider && before.model === choice.model && before.jev === jev) return { state: "kept", provider: choice.provider };

  const template = options.templateRoot ? await templates(options.templateRoot) : {};
  const councilText = `${JSON.stringify(autoCouncilSettings(choice, jev, template.council), null, 2)}\n`;
  const supervisorText = `${JSON.stringify(autoSupervisorSettings(choice, template.supervisor), null, 2)}\n`;
  await mkdir(home, { recursive: true });
  await writeFile(councilPath, councilText, "utf8");
  await writeFile(supervisorPath, supervisorText, "utf8");
  const record: AutoModelsRecord = { schema: AUTO_MODELS_SCHEMA, provider: choice.provider, model: choice.model, jev, council: sha(councilText), supervisor: sha(supervisorText), at: (options.now ?? new Date()).toISOString() };
  await writeFile(join(home, AUTO_MODELS_FILE), `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return { state: "written", provider: choice.provider };
}

/** A plain line about who chose the models, for status screens. */
export function autoModelsLine(state: AutoModelsState, where: { switchOff: string }): string | undefined {
  if (state.state === "auto" && state.provider === "hosted") return `Models: Notched Hosted picks them (your plan); they follow your keys until you edit ~/.notched/notched.council.json or notched.supervisor.json, or ${where.switchOff}`;
  if (state.state === "auto") return `Models: chosen by Notched for your ${PROVIDERS[state.provider].name} key (${state.model}${state.jev ? ", Jev for the quick check" : ""}); they follow your keys until you edit ~/.notched/notched.council.json or notched.supervisor.json, or ${where.switchOff}`;
  if (state.state === "own") return "Models: your own settings in ~/.notched (Notched does not change them)";
  return undefined;
}

export function autoCouncilSettings(choice: { provider: ProviderId; model: string }, jev: boolean, template: Record<string, any> | undefined): Record<string, unknown> {
  const confidenceThreshold = typeof template?.triage?.confidenceThreshold === "number" ? template.triage.confidenceThreshold : 0.85;
  // Jev first and OpenRouter after it keeps the original file form, which every reader of these settings knows.
  const hosted = choice.provider === "hosted";
  const triageModel = hosted ? HOSTED_KINDS.fast : choice.model;
  const triage = jev && choice.provider === "openrouter"
    ? { confidenceThreshold, jev: { model: AUTO_JEV_MODEL }, openrouter: { model: choice.model } }
    : { confidenceThreshold, models: [...(jev ? [{ provider: "jev", model: AUTO_JEV_MODEL }] : []), { provider: choice.provider, model: triageModel }] };
  return {
    schemaVersion: "notched.council/2",
    tier: "cheap",
    budgets: record(template?.budgets) ? template.budgets : COUNCIL_BUDGETS,
    members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: choice.provider, model: hosted && id === "judge" ? HOSTED_KINDS.strong : choice.model })),
    triage,
  };
}

export function autoSupervisorSettings(choice: { provider: ProviderId; model: string }, template: Record<string, any> | undefined): Record<string, unknown> {
  return {
    schemaVersion: "notched.supervisor/1",
    provider: choice.provider,
    model: choice.model,
    ...(choice.provider === "hosted" ? { kinds: { ...HOSTED_KINDS } } : {}),
    budgets: record(template?.budgets) ? template.budgets : SUPERVISOR_BUDGETS,
    maxDiffChars: typeof template?.maxDiffChars === "number" ? template.maxDiffChars : 30000,
  };
}

async function templates(root: string): Promise<{ council?: Record<string, any>; supervisor?: Record<string, any> }> {
  const parse = (text: string | undefined) => { try { const value: unknown = text === undefined ? undefined : JSON.parse(text); return record(value) ? value : undefined; } catch { return undefined; } };
  const council = parse(await readText(join(root, COUNCIL_FILE)));
  const supervisor = parse(await readText(join(root, SUPERVISOR_FILE)));
  return { ...(council ? { council } : {}), ...(supervisor ? { supervisor } : {}) };
}

async function readRecord(home: string): Promise<AutoModelsRecord | undefined> {
  try {
    const value = JSON.parse((await readText(join(home, AUTO_MODELS_FILE))) ?? "null") as AutoModelsRecord | null;
    return value?.schema === AUTO_MODELS_SCHEMA && typeof value.council === "string" && typeof value.supervisor === "string" && typeof value.provider === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return undefined;
  }
}

function sha(text: string): string {
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function record(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
