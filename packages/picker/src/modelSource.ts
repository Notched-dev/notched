import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findConfigFile, notchedHome, readProfileSettings } from "@notched/home";
import { HOSTED_DEFAULT_URL, isProviderId, loadProviderEnvironment, providerReady, PROVIDERS, type ProviderEnvironment, type ProviderId } from "@notched/models";
import { AUTO_JEV_MODEL, AUTO_MODEL_PROVIDERS, autoCouncilSettings, autoSupervisorSettings } from "./autoModels.js";

/**
 * Where Council's and Supervisor's model calls go: the user's own keys, or Notched Hosted (a plan, with a Notched token
 * instead of a model key). Both can be chosen, for the whole machine or for one Profile.
 *
 * - `own`: every planning and review model uses an own key.
 * - `hosted`: every one of them uses Notched Hosted.
 * - `mixed`: some of each (set by hand).
 * - `none`: no settings yet.
 *
 * The quick check (triage) does not decide the source: it is optional and tried in order.
 */
export type ModelSource = "own" | "hosted" | "mixed" | "none";

const COUNCIL_FILE = "notched.council.json";
const SUPERVISOR_FILE = "notched.supervisor.json";

export interface ModelSettingsShape {
  members?: ReadonlyArray<{ id?: string; provider: string; model?: string }>;
  triage?: { models?: ReadonlyArray<{ provider: string; model?: string }> } | undefined;
}
export interface SupervisorShape { provider: string; model?: string }

export function modelSourceOf(council: ModelSettingsShape | null | undefined, supervisor: SupervisorShape | null | undefined): ModelSource {
  const providers = [...(council?.members ?? []).map((member) => member.provider), ...(supervisor ? [supervisor.provider] : [])];
  if (providers.length === 0) return "none";
  const hosted = providers.filter((provider) => provider === "hosted").length;
  return hosted === 0 ? "own" : hosted === providers.length ? "hosted" : "mixed";
}

/** In a few words, for labels: "Notched Hosted", "Your own keys (OpenRouter)", "Mixed: ...". */
export function modelSourceLabel(source: ModelSource, council?: ModelSettingsShape | null, supervisor?: SupervisorShape | null): string {
  const own = [...new Set([...(council?.members ?? []).map((member) => member.provider), ...(supervisor ? [supervisor.provider] : [])].filter((provider) => provider !== "hosted"))]
    .map((provider) => (isProviderId(provider) ? PROVIDERS[provider].name : provider));
  if (source === "hosted") return "Notched Hosted";
  if (source === "own") return `Your own keys${own.length ? ` (${own.join(", ")})` : ""}`;
  if (source === "mixed") return `Mixed: Notched Hosted and your own keys${own.length ? ` (${own.join(", ")})` : ""}`;
  return "Not set up";
}

/** Something a step needs before it can run, and where to fix it. Never a value. */
export interface ModelFix {
  provider: ProviderId;
  providerName: string;
  /** `hosted`: connect a Notched account (a token; the address only for a server other than notched.dev); `key` or `address`: add that setting. */
  kind: "hosted" | "key" | "address";
  /** The settings to add, by name (for Hosted: the token, and the address while there is no public one). */
  variables: string[];
  users: string[];
  /** A short button label: "Connect account", "Add OpenRouter key". */
  action: string;
}

/**
 * What the given settings need but this machine lacks: a Notched account for Hosted, or a provider's key or address.
 * The quick check is left out (optional: Council tries the next model or plans anyway).
 */
export function modelFixes(council: ModelSettingsShape | null | undefined, supervisor: SupervisorShape | null | undefined, env: ProviderEnvironment): ModelFix[] {
  const users = new Map<ProviderId, Set<string>>();
  const use = (provider: string, who: string) => { if (isProviderId(provider)) users.set(provider, (users.get(provider) ?? new Set()).add(who)); };
  for (const member of council?.members ?? []) use(member.provider, "Council");
  if (supervisor) use(supervisor.provider, "Supervisor");
  return [...users].filter(([provider]) => !providerReady(provider, env)).map(([provider, who]) => {
    const info = PROVIDERS[provider];
    // An address with a public default (Notched Hosted's) is never something to add.
    const missing = [info.keyVariable, ...info.extraVariables].filter((name) => !env[name] && name !== "JEV_BASE_URL" && !(name === "NOTCHED_HOSTED_URL" && HOSTED_DEFAULT_URL) && (info.keyRequired || name !== info.keyVariable));
    if (info.plan) return { provider, providerName: info.name, kind: "hosted" as const, variables: missing, users: [...who], action: "Connect account" };
    const kind = info.keyRequired && missing.includes(info.keyVariable) ? "key" as const : "address" as const;
    return { provider, providerName: info.name, kind, variables: missing, users: [...who], action: `Add ${info.name} ${kind}` };
  });
}

export interface EffectiveModelSource {
  source: ModelSource;
  label: string;
  /** What decides: the project's own settings files, a Profile's own settings, or the machine's. */
  decidedBy: "project" | "profile" | "machine" | "none";
  fixes: ModelFix[];
}

/**
 * Where a run's Council and Supervisor calls go in `projectRoot`: the project's own settings files win, then a
 * Profile's own settings (when `profileId` is given), then the machine's. `pluginVariables` names settings the
 * Claude Code plugin holds (counted as present; never read). A Profile settings file that cannot be read is
 * ignored here: the run itself stops on it, with the reason.
 */
export async function readModelSource(projectRoot: string, options: { environment?: NodeJS.ProcessEnv; profileId?: string; pluginVariables?: readonly string[] } = {}): Promise<EffectiveModelSource> {
  const environment = options.environment ?? process.env;
  const councilFile = findConfigFile(projectRoot, COUNCIL_FILE, environment);
  const supervisorFile = findConfigFile(projectRoot, SUPERVISOR_FILE, environment);
  let council = asSettings(await readJson(councilFile?.path));
  let supervisor = asSupervisor(await readJson(supervisorFile?.path));
  let decidedBy: EffectiveModelSource["decidedBy"] = councilFile?.source === "project" || supervisorFile?.source === "project" ? "project" : councilFile || supervisorFile ? "machine" : "none";
  if (decidedBy !== "project" && options.profileId) {
    const own = await readProfileSettings(options.profileId, environment).catch(() => undefined);
    if (record(own?.council) && Array.isArray(own.council.members)) { council = { ...council, members: own.council.members }; decidedBy = "profile"; }
    if (record(own?.supervisor) && typeof own.supervisor.provider === "string") { supervisor = { ...supervisor, ...(own.supervisor as unknown as SupervisorShape) }; decidedBy = "profile"; }
  }
  const env: ProviderEnvironment = { ...(await loadProviderEnvironment(projectRoot, environment)) };
  for (const name of options.pluginVariables ?? []) if (!env[name as keyof ProviderEnvironment]) (env as Record<string, string>)[name] = "(held by the plugin)";
  const source = modelSourceOf(council, supervisor);
  return { source, label: modelSourceLabel(source, council, supervisor), decidedBy, fixes: modelFixes(council, supervisor, env) };
}

// ------------------------------------------------------------------ switching the machine's models

/** The own-key settings in use before the machine switched to Hosted, so switching back restores them exactly. */
export const OWN_MODELS_BACKUP_FILE = "notched.models-own.json";
const BACKUP_SCHEMA = "notched.models-own/1";
const HOSTED_CHOICE = { provider: "hosted" as ProviderId, model: "balanced" };

export interface ModelSourcePlan {
  target: "own" | "hosted";
  councilPath: string;
  supervisorPath: string;
  council: Record<string, unknown>;
  supervisor: Record<string, unknown>;
  /** Written before switching to Hosted: the current own-key settings, to come back to. */
  backup?: { path: string; text: string };
  changes: string[];
  /** What still has to be added before the new settings can run. */
  fixes: ModelFix[];
}

/**
 * Settings that put the machine's Council and Supervisor on `target`, keeping budgets and thresholds. To Hosted:
 * kinds (judge strong, other seats and Supervisor balanced, quick check fast; a Jev key stays the quick check's first
 * choice). Back to own keys: the settings saved when the machine left them, else a model from the first own key here
 * (OpenRouter's default without any). Writes nothing.
 */
export async function planModelSource(target: "own" | "hosted", options: { environment?: NodeJS.ProcessEnv; projectRoot?: string } = {}): Promise<ModelSourcePlan> {
  const environment = options.environment ?? process.env;
  const home = notchedHome(environment);
  const councilPath = join(home, COUNCIL_FILE);
  const supervisorPath = join(home, SUPERVISOR_FILE);
  const [councilNow, supervisorNow, backup] = await Promise.all([readJson(councilPath), readJson(supervisorPath), readBackup(home)]);
  const env = await loadProviderEnvironment(options.projectRoot, environment);
  const sourceNow = modelSourceOf(asSettings(councilNow), asSupervisor(supervisorNow));
  const changes: string[] = [];
  let council: Record<string, unknown>;
  let supervisor: Record<string, unknown>;
  let backupWrite: ModelSourcePlan["backup"];
  if (target === "hosted") {
    const jev = providerReady("jev", env);
    council = autoCouncilSettings(HOSTED_CHOICE, jev, record(councilNow) ? councilNow : undefined);
    supervisor = autoSupervisorSettings(HOSTED_CHOICE, record(supervisorNow) ? supervisorNow : undefined);
    changes.push("Council: the judge on Notched Hosted's strong models, the pragmatist and visionary on balanced; the quick check on fast" + (jev ? ", after your Jev key." : "."));
    changes.push("Supervisor: Notched Hosted, balanced (Profiles that ask for fast or strong get those).");
    if (sourceNow === "own" || sourceNow === "mixed") {
      backupWrite = { path: join(home, OWN_MODELS_BACKUP_FILE), text: `${JSON.stringify({ schema: BACKUP_SCHEMA, council: councilNow, supervisor: supervisorNow, at: new Date().toISOString() }, null, 2)}\n` };
      changes.push(`Your current models are kept in ${backupWrite.path}, so switching back to your own keys restores them.`);
    }
  } else if (backup) {
    council = backup.council;
    supervisor = backup.supervisor;
    changes.push(`Council and Supervisor go back to the models you used before Notched Hosted (from ${join(home, OWN_MODELS_BACKUP_FILE)}).`);
  } else {
    const choice = AUTO_MODEL_PROVIDERS.find((item) => item.provider !== "hosted" && providerReady(item.provider, env)) ?? AUTO_MODEL_PROVIDERS[0]!;
    const jev = providerReady("jev", env);
    council = autoCouncilSettings(choice, jev, record(councilNow) ? councilNow : undefined);
    supervisor = autoSupervisorSettings(choice, record(supervisorNow) ? supervisorNow : undefined);
    changes.push(`Council and Supervisor: ${PROVIDERS[choice.provider].name}, ${choice.model}${jev ? `; the quick check first on Jev (${AUTO_JEV_MODEL})` : ""}.`);
  }
  changes.unshift(`Save ${councilPath} and ${supervisorPath}. Budgets stay as they are. Projects with their own settings files keep theirs.`);
  changes.push("Notched no longer changes these models when your keys change; your choice stays until you change it.");
  const fixes = modelFixes(asSettings(council), asSupervisor(supervisor), env);
  return { target, councilPath, supervisorPath, council, supervisor, ...(backupWrite ? { backup: backupWrite } : {}), changes, fixes };
}

export async function applyModelSource(plan: ModelSourcePlan): Promise<string[]> {
  await mkdir(dirname(plan.councilPath), { recursive: true });
  if (plan.backup) await writeFile(plan.backup.path, plan.backup.text, "utf8");
  await writeFile(plan.councilPath, `${JSON.stringify(plan.council, null, 2)}\n`, "utf8");
  await writeFile(plan.supervisorPath, `${JSON.stringify(plan.supervisor, null, 2)}\n`, "utf8");
  // The choice is the user's now: models no longer follow keys (the auto record would otherwise not match anyway).
  await rm(join(dirname(plan.councilPath), "notched.models-auto.json"), { force: true }).catch(() => undefined);
  return [`Saved ${plan.councilPath}.`, `Saved ${plan.supervisorPath}.`, ...(plan.backup ? [`Kept your previous models in ${plan.backup.path}.`] : [])];
}

/**
 * A Profile's own model sections that put it on `target`: Hosted kinds, or own-key models (the ones saved before the
 * machine went to Hosted, else the first own key here). `null` sections mean "the same as every Profile".
 */
export async function profileSectionsFor(target: "own" | "hosted", options: { environment?: NodeJS.ProcessEnv; projectRoot?: string } = {}): Promise<{ council: Record<string, unknown>; supervisor: Record<string, unknown> }> {
  if (target === "hosted") {
    return {
      council: { members: [{ id: "judge", provider: "hosted", model: "strong" }, { id: "pragmatist", provider: "hosted", model: "balanced" }, { id: "visionary", provider: "hosted", model: "balanced" }], triage: { models: [{ provider: "hosted", model: "fast" }] } },
      supervisor: { provider: "hosted", model: "balanced", kinds: { fast: "fast", balanced: "balanced", strong: "strong" } },
    };
  }
  const environment = options.environment ?? process.env;
  const backup = await readBackup(notchedHome(environment));
  const backupCouncil = asSettings(backup?.council);
  const backupSupervisor = asSupervisor(backup?.supervisor);
  if (backup && modelSourceOf(backupCouncil, backupSupervisor) === "own") {
    const triage = record(backup.council.triage) && Array.isArray(backup.council.triage.models) ? { triage: { models: backup.council.triage.models } } : {};
    const kinds = record(backup.supervisor.kinds) ? { kinds: backup.supervisor.kinds } : {};
    return { council: { members: backup.council.members, ...triage }, supervisor: { provider: backup.supervisor.provider, model: backup.supervisor.model, ...kinds } };
  }
  const env = await loadProviderEnvironment(options.projectRoot, environment);
  const choice = AUTO_MODEL_PROVIDERS.find((item) => item.provider !== "hosted" && providerReady(item.provider, env)) ?? AUTO_MODEL_PROVIDERS[0]!;
  return {
    council: { members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: choice.provider, model: choice.model })), triage: { models: [{ provider: choice.provider, model: choice.model }] } },
    supervisor: { provider: choice.provider, model: choice.model },
  };
}

async function readBackup(home: string): Promise<{ council: Record<string, any>; supervisor: Record<string, any> } | undefined> {
  const value = await readJson(join(home, OWN_MODELS_BACKUP_FILE));
  return record(value) && value.schema === BACKUP_SCHEMA && record(value.council) && record(value.supervisor) ? { council: value.council, supervisor: value.supervisor } : undefined;
}

function asSettings(value: unknown): ModelSettingsShape | undefined {
  return record(value) && Array.isArray(value.members) ? (value as ModelSettingsShape) : undefined;
}
function asSupervisor(value: unknown): SupervisorShape | undefined {
  return record(value) && typeof value.provider === "string" ? (value as unknown as SupervisorShape) : undefined;
}
async function readJson(path: string | undefined): Promise<unknown> {
  if (!path) return undefined;
  try { return JSON.parse((await readFile(path, "utf8")).replace(/^﻿/, "")); } catch { return undefined; }
}
function record(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
