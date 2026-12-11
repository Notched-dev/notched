// Machine-level truth for Settings: is Notched installed for every project, where does each provider key come from,
// and which Council/Supervisor settings file applies. Sources are reported, never key values.
import { readFile } from "node:fs/promises";
import { notchedInstallStatus, pluginInUse, readPluginState, sourceWithPlugin, type NotchedInstallStatus } from "@notched/adapter-claude-code";
import { findConfigFile, notchedHome, type FoundConfig } from "@notched/home";
import { describeProviderSettings, type ProviderSettingName, type ProviderSettingSource } from "@notched/models";

const MAX_CONFIG_BYTES = 512 * 1024;

export interface ConfigView {
  source: "project" | "machine";
  path: string;
  /** Plain text for where the file is. */
  where: string;
  /** A few non-secret facts from the file, never prompts or keys. */
  provider: string | null;
  model: string | null;
  triage: { provider: string | null; model: string | null } | null;
  memberCount: number | null;
}

export interface SettingsView {
  notchedHome: string;
  install: NotchedInstallStatus;
  /** Claude Code runs Notched through the Notched plugin (its hooks ran recently on this machine). */
  plugin: boolean;
  providers: Array<{
    id: string;
    label: string;
    setting: ProviderSettingName;
    source: ProviderSettingSource | "plugin";
    where: string;
  }>;
  council: ConfigView | null;
  supervisor: ConfigView | null;
}

function providerSourceText(source: ProviderSettingSource | "plugin", home: string): string {
  if (source === "environment") return "set in the environment";
  if (source === "plugin") return "found in the Notched plugin's settings in Claude Code";
  if (source === "project") return "found in this project's .env.local";
  if (source === "machine") return `found in ${home}/.env.local`;
  return "missing";
}

function configWhere(source: FoundConfig["source"], path: string, home: string): string {
  return source === "project" ? "this project's own file" : `Notched's per-machine folder (${home})`;
}

async function readConfig(file: FoundConfig, home: string): Promise<ConfigView> {
  const view: ConfigView = { source: file.source, path: file.path, where: configWhere(file.source, file.path, home), provider: null, model: null, triage: null, memberCount: null };
  let parsed: unknown;
  try {
    const text = await readFile(file.path, "utf8");
    if (text.length > MAX_CONFIG_BYTES) return view;
    parsed = JSON.parse(text) as unknown;
  } catch {
    return view;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return view;
  const record = parsed as Record<string, unknown>;
  if (typeof record["provider"] === "string") view.provider = record["provider"];
  if (typeof record["model"] === "string") view.model = record["model"];
  if (Array.isArray(record["members"])) {
    view.memberCount = record["members"].length;
    const first = record["members"].find((member): member is Record<string, unknown> => typeof member === "object" && member !== null && !Array.isArray(member));
    if (first) {
      if (view.provider === null && typeof first["provider"] === "string") view.provider = first["provider"];
      if (view.model === null && typeof first["model"] === "string") view.model = first["model"];
    }
  }
  const triage = record["triage"];
  if (typeof triage === "object" && triage !== null && !Array.isArray(triage)) {
    const triageRecord = triage as Record<string, unknown>;
    const provider = ["jev", "openrouter"].find((id) => typeof triageRecord[id] === "object" && triageRecord[id] !== null) ?? null;
    const inner = provider ? (triageRecord[provider] as Record<string, unknown>) : undefined;
    view.triage = { provider, model: inner && typeof inner["model"] === "string" ? inner["model"] : null };
  }
  return view;
}

/** Everything Settings shows, from the same sources `notched doctor` uses. */
export async function readSettings(projectRoot: string): Promise<SettingsView> {
  const home = notchedHome();
  const [install, raw, pluginState] = await Promise.all([notchedInstallStatus(projectRoot), describeProviderSettings(projectRoot), readPluginState()]);
  const sources = { OPENROUTER_API_KEY: sourceWithPlugin(raw.OPENROUTER_API_KEY, "OPENROUTER_API_KEY", pluginState), JEV_API_KEY: sourceWithPlugin(raw.JEV_API_KEY, "JEV_API_KEY", pluginState) };
  const councilFile = findConfigFile(projectRoot, "notched.council.json");
  const supervisorFile = findConfigFile(projectRoot, "notched.supervisor.json");
  const [council, supervisor] = await Promise.all([
    councilFile ? readConfig(councilFile, home) : Promise.resolve(null),
    supervisorFile ? readConfig(supervisorFile, home) : Promise.resolve(null),
  ]);
  return {
    notchedHome: home,
    install,
    plugin: pluginInUse(pluginState),
    providers: [
      { id: "openrouter", label: "OpenRouter", setting: "OPENROUTER_API_KEY", source: sources.OPENROUTER_API_KEY, where: providerSourceText(sources.OPENROUTER_API_KEY, home) },
      { id: "jev", label: "Jev", setting: "JEV_API_KEY", source: sources.JEV_API_KEY, where: providerSourceText(sources.JEV_API_KEY, home) },
    ],
    council,
    supervisor,
  };
}
