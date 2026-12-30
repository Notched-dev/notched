// Settings: provider keys and the models Council and Supervisor use, set from Desktop.
//
// Keys are written to Notched's per-machine .env.local and never returned: a preview holds the value server-side with
// its single-use token, the response names only the variable, and the apply writes atomically with owner-only
// permissions where the OS allows. Council and Supervisor settings are validated with the packages' own validators and
// written to Notched's per-machine folder; a project's own file wins and is never edited from here.
//
// A Profile can have its own models (profile-settings/<profileId>.json), layered over the machine's settings when it
// runs. Only the parts that differ are saved; removing them puts the Profile back on the machine's defaults.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readPluginState, sourceWithPlugin } from "@notched/adapter-claude-code";
import { applyCouncilProfileSettings, COUNCIL_CONFIG_FILE, COUNCIL_RUNTIME_PROVIDERS, councilSettingsFileText, validateCouncilConfig, validateCouncilSettings, type CouncilSettings } from "@notched/council";
import { findConfigFile, notchedHome, PROFILE_SETTINGS_SCHEMA, profileSettingsPath, readProfileSettings } from "@notched/home";
import { createProvider, describeProviderSettings, HostedError, loadProviderEnvironment, PROVIDER_IDS, PROVIDER_SETTINGS, PROVIDERS, providerReady, type HostedProvider, type ProviderEnvironment, type ProviderSettingName, type ProviderSettingSource } from "@notched/models";
import { applyModelSource, modelFixes, modelSourceLabel, modelSourceOf, planModelSource, profileSectionsFor, type ModelFix, type ModelSource, type ModelSourcePlan } from "@notched/picker";
import { applySupervisorProfileSettings, SUPERVISOR_CONFIG_FILE, validateSupervisorConfig, type SupervisorConfig } from "@notched/supervisor";
import type { RouteHelpers, ScreenRoutes } from "./routes.js";

const MAX_VALUE_LENGTH = 4096;
const MAX_FILE_BYTES = 256 * 1024;

interface KeyPlan { name: ProviderSettingName; value: string | null }
interface FilePlan { path: string; text: string }
/** text null: remove the file (the Profile goes back to the machine's defaults). */
interface ProfileSettingsPlan { path: string; text: string | null }

export const modelSettingsRoutes: ScreenRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/settings/models" && method === "GET") {
    helpers.sendJson(response, 200, await readModelSettings(helpers.projectRoot, helpers.notchedRoot));
    return true;
  }
  // Own keys or Notched Hosted, for every Profile on this machine.
  if (url.pathname === "/api/settings/model-source/preview" && method === "POST") {
    const target = asRecord(await helpers.readJsonBody(request))["target"];
    if (target !== "own" && target !== "hosted") helpers.fail(400, "target must be own or hosted.");
    refuseProjectFile(helpers, COUNCIL_CONFIG_FILE);
    const plan = await planModelSource(target as "own" | "hosted", { projectRoot: helpers.projectRoot });
    const token = helpers.previews.remember("model-source", plan);
    helpers.sendJson(response, 200, { token, changes: [...plan.changes, ...plan.fixes.map(fixSentence)], fixes: plan.fixes });
    return true;
  }
  if (url.pathname === "/api/settings/model-source/apply" && method === "POST") {
    const plan = takePlan<ModelSourcePlan>(helpers, "model-source", await helpers.readJsonBody(request));
    const done = await applyModelSource(plan);
    helpers.sendJson(response, 200, { done, settings: await readModelSettings(helpers.projectRoot, helpers.notchedRoot) });
    return true;
  }
  // This period's use of the Hosted plan: asked of Notched's server only when the screen shows it.
  if (url.pathname === "/api/hosted/allowance" && method === "GET") {
    helpers.sendJson(response, 200, await readHostedAllowance(helpers.projectRoot));
    return true;
  }
  // One Profile on own keys, on Hosted, or back to what every Profile uses.
  if (url.pathname === "/api/profile-settings/source/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    const profileId = typeof body["profileId"] === "string" ? body["profileId"] : "";
    const path = profileSettingsPath(profileId);
    if (!path) helpers.fail(400, "Unknown Profile id.");
    const target = body["target"];
    if (target !== "own" && target !== "hosted" && target !== "default") helpers.fail(400, "target must be own, hosted or default.");
    const name = typeof body["profileName"] === "string" && body["profileName"].trim() ? body["profileName"].trim().slice(0, 120) : profileId;
    const machine = await readModelSettings(helpers.projectRoot, helpers.notchedRoot);
    // Own keys when every Profile already uses them is simply "the same as every Profile".
    const sameAsMachine = target === "default" || (target === "own" && machine.modelSource.source === "own");
    let text: string | null = null;
    const changes: string[] = [];
    if (!sameAsMachine) {
      if (!machine.council.settings || !machine.supervisor.settings) helpers.fail(409, "Council and Supervisor have no settings on this machine to start from. Set them up in Settings first.");
      const sections = await profileSectionsFor(target as "own" | "hosted", { projectRoot: helpers.projectRoot });
      const council = applyCouncilProfileSettings(machine.council.settings as CouncilSettings, sections.council);
      const supervisor = applySupervisorProfileSettings(machine.supervisor.settings as SupervisorConfig, sections.supervisor);
      if (!council.settings || !supervisor.config) helpers.fail(400, `These models aren't valid: ${[...council.errors, ...supervisor.errors].join(" ")}`);
      text = `${JSON.stringify({ schemaVersion: PROFILE_SETTINGS_SCHEMA, council: sections.council, supervisor: sections.supervisor }, null, 2)}\n`;
      changes.push(`Save ${name}'s own models in ${path}. Budgets stay the machine's.`);
      changes.push(...(council.settings as CouncilSettings).members.map((member) => `Council ${capitalize(member.id)}: ${PROVIDERS[member.provider].name}, ${member.model}`));
      changes.push(`Supervisor: ${PROVIDERS[(supervisor.config as SupervisorConfig).provider].name}, ${(supervisor.config as SupervisorConfig).model}`);
      const env = await loadProviderEnvironment(helpers.projectRoot);
      changes.push(...modelFixes(council.settings as CouncilSettings, supervisor.config as SupervisorConfig, env).map(fixSentence));
    } else changes.push(`Remove ${path}: ${name} uses the models every Profile uses (${machine.modelSource.label}).`);
    if (machine.council.source === "project" || machine.supervisor.source === "project") changes.push("This project has its own settings file, which still decides in this project.");
    const token = helpers.previews.remember("profile-settings", { path: path as string, text } satisfies ProfileSettingsPlan);
    helpers.sendJson(response, 200, { token, changes });
    return true;
  }
  if (url.pathname === "/api/settings/keys/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    const name = body["name"];
    if (typeof name !== "string" || !(PROVIDER_SETTINGS as readonly string[]).includes(name)) helpers.fail(400, "Unknown setting name.");
    const settingName = name as ProviderSettingName;
    const remove = body["remove"] === true;
    let value: string | null = null;
    if (!remove) {
      const raw = body["value"];
      if (typeof raw !== "string" || !raw.trim()) helpers.fail(400, "Enter a value.");
      value = (raw as string).trim();
      if (value.length > MAX_VALUE_LENGTH || /[\r\n\0]/.test(value)) helpers.fail(400, "That value is too long or has a line break.");
    }
    const home = notchedHome();
    const token = helpers.previews.remember("settings-key", { name: settingName, value } satisfies KeyPlan);
    const [sources, pluginState] = await Promise.all([describeProviderSettings(helpers.projectRoot), readPluginState()]);
    const changes = [
      remove ? `Remove ${settingName} from ${join(home, ".env.local")}. Other lines are kept.` : `Save ${settingName} in ${join(home, ".env.local")}. Other lines are kept; the value is never shown again.`,
      ...(sources[settingName] === "project" ? [`This project's own .env.local also sets ${settingName}, and it wins in this project.`] : []),
      ...(sources[settingName] === "environment" ? [`${settingName} is also set in the environment, which wins everywhere.`] : []),
      ...(sourceWithPlugin(sources[settingName], settingName, pluginState) === "plugin" ? [`The Notched plugin's settings in Claude Code also hold ${settingName}, and Claude Code sessions use that one. Change it there: /plugin, then Notched, then Configure options.`] : []),
    ];
    helpers.sendJson(response, 200, { token, changes });
    return true;
  }
  if (url.pathname === "/api/settings/keys/apply" && method === "POST") {
    const plan = takePlan<KeyPlan>(helpers, "settings-key", await helpers.readJsonBody(request));
    await writeEnvSetting(join(notchedHome(), ".env.local"), plan.name, plan.value);
    helpers.sendJson(response, 200, { done: [plan.value === null ? `Removed ${plan.name}.` : `Saved ${plan.name}.`], settings: await readModelSettings(helpers.projectRoot, helpers.notchedRoot) });
    return true;
  }
  if (url.pathname === "/api/settings/council/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    refuseProjectFile(helpers, COUNCIL_CONFIG_FILE);
    const parsed = validateCouncilSettings(body["settings"]);
    if (!parsed.settings) helpers.fail(400, `These Council settings aren't valid: ${parsed.errors.join(" ")}`);
    const settings = parsed.settings as CouncilSettings;
    const text = councilSettingsFileText(settings);
    const runtime = validateCouncilConfig(JSON.parse(text));
    if (!runtime.config) helpers.fail(409, `Council can't use these settings yet: ${runtime.errors.join(" ")}`);
    const path = join(notchedHome(), COUNCIL_CONFIG_FILE);
    const token = helpers.previews.remember("settings-council", { path, text } satisfies FilePlan);
    helpers.sendJson(response, 200, {
      token,
      changes: [
        `Save Council settings in ${path}.`,
        ...settings.members.map((member) => `${capitalize(member.id)}: ${PROVIDERS[member.provider].name}, ${member.model}`),
        ...(settings.triage ? [`Quick check first: ${settings.triage.models.map((item) => `${PROVIDERS[item.provider].name} (${item.model})`).join(", then ")}`] : ["No quick check first: every prompt is planned."]),
        `Budget per prompt: ${settings.budgets.maxTotalTokens} tokens, $${settings.budgets.maxCostUsd}, ${Math.round(settings.budgets.maxTimeMs / 1000)} s.`,
      ],
    });
    return true;
  }
  if (url.pathname === "/api/settings/supervisor/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    refuseProjectFile(helpers, SUPERVISOR_CONFIG_FILE);
    const parsed = validateSupervisorConfig(body["settings"]);
    if (!parsed.config) helpers.fail(400, `These Supervisor settings aren't valid: ${parsed.errors.join(" ")}`);
    const config = parsed.config as SupervisorConfig;
    const path = join(notchedHome(), SUPERVISOR_CONFIG_FILE);
    const token = helpers.previews.remember("settings-supervisor", { path, text: `${JSON.stringify(config, null, 2)}\n` } satisfies FilePlan);
    helpers.sendJson(response, 200, {
      token,
      changes: [
        `Save Supervisor settings in ${path}.`,
        `Final review (Notch 3): ${PROVIDERS[config.provider].name}, ${config.model}.`,
        `Profiles that ask for a model kind: ${(["fast", "balanced", "strong"] as const).map((kind) => `${kind} ${config.kinds?.[kind] ?? `${config.model} (the model above)`}`).join(", ")}.`,
        `Budget per review: ${config.budgets.maxTotalTokens} tokens, $${config.budgets.maxCostUsd}, ${Math.round(config.budgets.maxTimeMs / 1000)} s.`,
      ],
    });
    return true;
  }
  if (url.pathname === "/api/profile-settings" && method === "GET") {
    const profileId = url.searchParams.get("profileId") ?? "";
    if (!profileSettingsPath(profileId)) helpers.fail(400, "Unknown Profile id.");
    helpers.sendJson(response, 200, await readProfileModels(helpers.projectRoot, helpers.notchedRoot, profileId));
    return true;
  }
  if (url.pathname === "/api/profile-settings/preview" && method === "POST") {
    const body = asRecord(await helpers.readJsonBody(request));
    const profileId = typeof body["profileId"] === "string" ? body["profileId"] : "";
    const path = profileSettingsPath(profileId);
    if (!path) helpers.fail(400, "Unknown Profile id.");
    const name = typeof body["profileName"] === "string" && body["profileName"].trim() ? body["profileName"].trim().slice(0, 120) : profileId;
    const machine = await readModelSettings(helpers.projectRoot, helpers.notchedRoot);
    const council = body["council"] ?? null;
    const supervisor = body["supervisor"] ?? null;
    const changes: string[] = [];
    if (council !== null) {
      if (!machine.council.settings) helpers.fail(409, "Council has no settings on this machine to start from. Set them up in Settings first.");
      const layered = applyCouncilProfileSettings(machine.council.settings as CouncilSettings, council);
      if (!layered.settings) helpers.fail(400, `These Council models aren't valid: ${layered.errors.join(" ")}`);
      changes.push(...(layered.settings as CouncilSettings).members.map((member) => `Council ${capitalize(member.id)}: ${PROVIDERS[member.provider].name}, ${member.model}`));
      if (machine.council.source === "project") changes.push(`This project has its own ${COUNCIL_CONFIG_FILE}, which still decides in this project.`);
      if (machine.council.isDefault) changes.push("Council has no settings saved on this machine yet; this Profile's models apply once Council is set up in Settings.");
    } else changes.push("Council: the same models as every Profile.");
    if (supervisor !== null) {
      if (!machine.supervisor.settings) helpers.fail(409, "Supervisor has no settings on this machine to start from. Set them up in Settings first.");
      const layered = applySupervisorProfileSettings(machine.supervisor.settings as SupervisorConfig, supervisor);
      if (!layered.config) helpers.fail(400, `These Supervisor models aren't valid: ${layered.errors.join(" ")}`);
      const config = layered.config as SupervisorConfig;
      changes.push(`Supervisor: ${PROVIDERS[config.provider].name}, ${config.model}`);
      if (machine.supervisor.source === "project") changes.push(`This project has its own ${SUPERVISOR_CONFIG_FILE}, which still decides in this project.`);
      if (machine.supervisor.isDefault) changes.push("Supervisor has no settings saved on this machine yet; this Profile's models apply once Supervisor is set up in Settings.");
    } else changes.push("Supervisor: the same model as every Profile.");
    const text = council === null && supervisor === null ? null
      : `${JSON.stringify({ schemaVersion: PROFILE_SETTINGS_SCHEMA, ...(council !== null ? { council } : {}), ...(supervisor !== null ? { supervisor } : {}) }, null, 2)}\n`;
    changes.unshift(text === null ? `Remove ${path}: ${name} uses the models every Profile uses.` : `Save ${name}'s own models in ${path}. Budgets stay the machine's.`);
    const token = helpers.previews.remember("profile-settings", { path: path as string, text } satisfies ProfileSettingsPlan);
    helpers.sendJson(response, 200, { token, changes });
    return true;
  }
  if (url.pathname === "/api/profile-settings/apply" && method === "POST") {
    const plan = takePlan<ProfileSettingsPlan>(helpers, "profile-settings", await helpers.readJsonBody(request));
    if (plan.text === null) await rm(plan.path, { force: true });
    else await writeFileAtomic(plan.path, plan.text);
    helpers.sendJson(response, 200, { done: [plan.text === null ? `Removed ${plan.path}.` : `Saved ${plan.path}.`] });
    return true;
  }
  for (const kind of ["council", "supervisor"] as const) {
    if (url.pathname === `/api/settings/${kind}/apply` && method === "POST") {
      const plan = takePlan<FilePlan>(helpers, `settings-${kind}`, await helpers.readJsonBody(request));
      await writeFileAtomic(plan.path, plan.text);
      helpers.sendJson(response, 200, { done: [`Saved ${plan.path}.`], settings: await readModelSettings(helpers.projectRoot, helpers.notchedRoot) });
      return true;
    }
  }
  return false;
};

// ------------------------------------------------------------------ reading

export interface ModelSettingsView {
  notchedHome: string;
  providers: Array<{
    id: string;
    name: string;
    note: string;
    structured: boolean;
    reportsCost: boolean;
    keyRequired: boolean;
    variables: Array<{ name: ProviderSettingName; secret: boolean; source: ProviderSettingSource | "plugin"; where: string }>;
  }>;
  councilRuntimeProviders: readonly string[];
  council: EditableConfig<CouncilSettings>;
  supervisor: EditableConfig<SupervisorConfig>;
  /** Where every Profile's models run on this machine (own keys or Notched Hosted), and what is missing to run. */
  modelSource: SourceView;
  /** Whether a Notched account is connected (a token found, and an address or the public one; never their values). */
  hosted: { connected: boolean; missing: string[] };
}

export interface SourceView { source: ModelSource; label: string; fixes: ModelFix[] }

interface EditableConfig<T> {
  /** "project": the project's own file decides and is not edited here. */
  source: "project" | "machine" | "none";
  path: string | null;
  /** The current settings, or Notched's defaults when there are none yet. */
  settings: T | null;
  isDefault: boolean;
  problem: string | null;
}

async function readModelSettings(projectRoot: string, notchedRoot: string): Promise<ModelSettingsView> {
  const home = notchedHome();
  const [sources, pluginState, env] = await Promise.all([describeProviderSettings(projectRoot), readPluginState(), usableEnvironment(projectRoot)]);
  const where = (source: ProviderSettingSource | "plugin") =>
    source === "environment" ? "set in the environment" : source === "plugin" ? "in the Notched plugin's settings in Claude Code (/plugin, then Notched, then Configure options)" : source === "project" ? "in this project's .env.local" : source === "machine" ? `in ${join(home, ".env.local")}` : "not set";
  const source = (name: ProviderSettingName) => sourceWithPlugin(sources[name], name, pluginState);
  const council = await readEditable(projectRoot, notchedRoot, COUNCIL_CONFIG_FILE, (value) => {
    const parsed = validateCouncilSettings(value);
    return parsed.settings ? { value: parsed.settings } : { problem: parsed.errors.join(" ") };
  });
  const supervisor = await readEditable(projectRoot, notchedRoot, SUPERVISOR_CONFIG_FILE, (value) => {
    const parsed = validateSupervisorConfig(value);
    return parsed.config ? { value: parsed.config } : { problem: parsed.errors.join(" ") };
  });
  return {
    notchedHome: home,
    providers: PROVIDER_IDS.map((id) => {
      const info = PROVIDERS[id];
      const names = [info.keyVariable, ...info.extraVariables] as ProviderSettingName[];
      return {
        id,
        name: info.name,
        note: info.note,
        structured: info.structured,
        reportsCost: info.reportsCost,
        keyRequired: info.keyRequired,
        // Keys and the Notched token are secrets: typed into a password field and never shown again.
        variables: names.map((name) => ({ name, secret: /_(KEY|TOKEN)$/.test(name), source: source(name), where: where(source(name)) })),
      };
    }),
    councilRuntimeProviders: COUNCIL_RUNTIME_PROVIDERS,
    council,
    supervisor,
    modelSource: sourceView(council.settings, supervisor.settings, env),
    hosted: { connected: providerReady("hosted", env), missing: [PROVIDERS.hosted.keyVariable, ...PROVIDERS.hosted.extraVariables].filter((name) => !env[name]) },
  };
}

/** Where the given settings run and what they still need. */
export function sourceView(council: CouncilSettings | null, supervisor: SupervisorConfig | null, env: ProviderEnvironment): SourceView {
  const source = modelSourceOf(council, supervisor);
  return { source, label: modelSourceLabel(source, council, supervisor), fixes: modelFixes(council, supervisor, env) };
}

/**
 * The provider settings this machine can use, counting those the Notched plugin holds in Claude Code (its hooks get
 * them; only their names are known here). Values are never returned.
 */
async function usableEnvironment(projectRoot: string): Promise<ProviderEnvironment> {
  const [env, pluginState] = await Promise.all([loadProviderEnvironment(projectRoot), readPluginState()]);
  for (const name of pluginState?.pluginSettings ?? []) (env as Record<string, string | undefined>)[name] ??= "held by the plugin";
  return env;
}

export type HostedAllowanceView =
  | { state: "not-connected" }
  | { state: "ok"; plan: string; periodUsed: number; periodEndsAt: string }
  | { state: "refused"; code: string; message: string; periodEndsAt?: string }
  | { state: "unreachable"; message: string };

/** The plan's use this period, from Notched's server; a token the plugin holds cannot be used from here. */
export async function readHostedAllowance(projectRoot: string): Promise<HostedAllowanceView> {
  const env = await loadProviderEnvironment(projectRoot);
  if (!providerReady("hosted", env)) return { state: "not-connected" };
  try {
    const allowance = await (createProvider("hosted", { projectRoot, getEnvironment: async () => env }) as HostedProvider).allowance();
    return { state: "ok", ...allowance };
  } catch (error) {
    if (error instanceof HostedError) return { state: "refused", code: error.code, message: error.message, ...(error.periodEndsAt ? { periodEndsAt: error.periodEndsAt } : {}) };
    return { state: "unreachable", message: "Notched Hosted could not be reached." };
  }
}

function fixSentence(fix: ModelFix): string {
  return fix.kind === "hosted"
    ? `${fix.users.join(" and ")} will not run until a Notched account is connected (${fix.variables.join(" and ")}): sign in on the Account screen.`
    : `${fix.users.join(" and ")} will not run until ${fix.variables.join(" and ")} is added: ${fix.action} in Settings.`;
}

export interface ProfileModelsView {
  profileId: string;
  path: string;
  /** The Profile's own sections as saved (null when it has none), or a problem reading them. */
  own: { council?: unknown; supervisor?: unknown } | null;
  problem: string | null;
  providers: Array<{ id: string; name: string; structured: boolean }>;
  councilRuntimeProviders: readonly string[];
  council: LayeredModels<CouncilSettings>;
  supervisor: LayeredModels<SupervisorConfig>;
  /** Where this Profile's models run here, and what is missing; `machine` is what every Profile uses. */
  modelSource: SourceView & { machine: SourceView; own: boolean };
}

interface LayeredModels<T> {
  /** "project": the project's own file decides here, whatever the Profile sets. */
  source: EditableConfig<T>["source"];
  /** The machine's settings (or Notched's defaults when there are none yet). */
  machine: T | null;
  /** What this Profile runs with here. */
  effective: T | null;
  /** True when the Profile's own models are what decide (not the machine's, not a project file). */
  own: boolean;
}

async function readProfileModels(projectRoot: string, notchedRoot: string, profileId: string): Promise<ProfileModelsView> {
  const machine = await readModelSettings(projectRoot, notchedRoot);
  let own: ProfileModelsView["own"] = null;
  let problem: string | null = null;
  try {
    const read = await readProfileSettings(profileId);
    if (read) own = { ...(read.council !== undefined ? { council: read.council } : {}), ...(read.supervisor !== undefined ? { supervisor: read.supervisor } : {}) };
  } catch (error) {
    problem = error instanceof Error ? error.message : String(error);
  }
  const layer = <T>(config: EditableConfig<T>, section: unknown, apply: (base: T, section: unknown) => { value?: T; errors: string[] }): LayeredModels<T> => {
    if (config.source === "project" || section === undefined || !config.settings) return { source: config.source, machine: config.settings, effective: config.settings, own: false };
    const layered = apply(config.settings, section);
    if (!layered.value) problem ??= layered.errors.join(" ");
    return { source: config.source, machine: config.settings, effective: layered.value ?? config.settings, own: layered.value !== undefined };
  };
  const council = layer(machine.council, own?.council, (base, section) => { const result = applyCouncilProfileSettings(base, section); return { ...(result.settings ? { value: result.settings } : {}), errors: result.errors }; });
  const supervisor = layer(machine.supervisor, own?.supervisor, (base, section) => { const result = applySupervisorProfileSettings(base, section); return { ...(result.config ? { value: result.config } : {}), errors: result.errors }; });
  const env = await usableEnvironment(projectRoot);
  return {
    profileId,
    path: profileSettingsPath(profileId) as string,
    own,
    problem,
    providers: machine.providers.map(({ id, name, structured }) => ({ id, name, structured })),
    councilRuntimeProviders: machine.councilRuntimeProviders,
    council,
    supervisor,
    modelSource: { ...sourceView(council.effective, supervisor.effective, env), machine: machine.modelSource, own: council.own || supervisor.own },
  };
}

/** Where each Profile with its own models runs (others run where every Profile does), for the library's tags. */
export async function readProfileSources(projectRoot: string, notchedRoot: string, profileIds: readonly string[]): Promise<{ machine: SourceView; profiles: Record<string, ModelSource> }> {
  const machine = await readModelSettings(projectRoot, notchedRoot);
  const profiles: Record<string, ModelSource> = {};
  for (const profileId of new Set(profileIds)) {
    if (!profileSettingsPath(profileId)) continue;
    const read = await readProfileSettings(profileId).catch(() => undefined);
    if (!read || (read.council === undefined && read.supervisor === undefined)) continue;
    const council = machine.council.source !== "project" && read.council !== undefined && machine.council.settings ? applyCouncilProfileSettings(machine.council.settings, read.council).settings ?? machine.council.settings : machine.council.settings;
    const supervisor = machine.supervisor.source !== "project" && read.supervisor !== undefined && machine.supervisor.settings ? applySupervisorProfileSettings(machine.supervisor.settings, read.supervisor).config ?? machine.supervisor.settings : machine.supervisor.settings;
    profiles[profileId] = modelSourceOf(council, supervisor);
  }
  return { machine: machine.modelSource, profiles };
}

async function readEditable<T>(projectRoot: string, notchedRoot: string, file: string, parse: (value: unknown) => { value?: T; problem?: string }): Promise<EditableConfig<T>> {
  const found = findConfigFile(projectRoot, file);
  // No settings yet: offer the defaults Notched ships with (the copy `notched install` would create).
  const path = found?.path ?? join(notchedRoot, file);
  let parsedValue: unknown;
  try {
    const text = await readFile(path, "utf8");
    if (text.length > MAX_FILE_BYTES) throw new Error("too large");
    parsedValue = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return { source: found ? found.source : "none", path: found?.path ?? null, settings: null, isDefault: !found, problem: found ? "The settings file could not be read." : null };
  }
  const parsed = parse(parsedValue);
  return { source: found ? found.source : "none", path: found?.path ?? null, settings: parsed.value ?? null, isDefault: !found, problem: parsed.problem ?? null };
}

// ------------------------------------------------------------------ writing

function takePlan<T>(helpers: RouteHelpers, kind: string, body: unknown): T {
  const record = asRecord(body);
  if (record["confirm"] !== true) helpers.fail(400, "Saving needs an explicit confirm after the preview.");
  const token = record["token"];
  if (typeof token !== "string" || !token) helpers.fail(400, "The preview token is required.");
  const plan = helpers.previews.take(kind, token as string);
  if (!plan) helpers.fail(400, "Unknown, expired, or already used preview. Preview again.");
  return plan as T;
}

function refuseProjectFile(helpers: RouteHelpers, file: string): void {
  const found = findConfigFile(helpers.projectRoot, file);
  if (found?.source === "project") helpers.fail(409, `This project has its own ${file}, which decides here. Edit that file in the project instead.`);
}

/** Sets or removes one NAME=value line in an env file, keeping every other line. */
export async function writeEnvSetting(path: string, name: string, value: string | null): Promise<void> {
  let lines: string[] = [];
  try {
    const text = await readFile(path, "utf8");
    if (text.length > MAX_FILE_BYTES) throw new Error(`${path} is too large to edit safely.`);
    lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const matches = (line: string) => new RegExp(`^\\s*${name}\\s*=`).test(line);
  const kept = lines.filter((line) => !matches(line));
  if (value !== null) kept.push(`${name}=${quoteEnv(value)}`);
  await writeFileAtomic(path, kept.length ? `${kept.join("\n")}\n` : "", 0o600);
}

/** Quotes a value when it would otherwise be read differently (spaces, a #, or quotes at the ends). */
function quoteEnv(value: string): string {
  if (!/[\s#'"]/.test(value)) return value;
  return value.includes('"') ? `'${value}'` : `"${value}"`;
}

async function writeFileAtomic(path: string, text: string, mode = 0o644): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { encoding: "utf8", flag: "wx", mode });
    await chmod(temporary, mode).catch(() => undefined);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
