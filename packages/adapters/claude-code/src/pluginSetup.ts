import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome } from "@notched/home";
import { projectProfileFileText, PROJECT_PROFILE_FILE } from "@notched/profiles";
import { defaultEdition } from "./machineInstall.js";

/**
 * Notched as a Claude Code plugin (docs/plugin.md). The plugin registers the
 * same hook as `notched install`, with `--plugin` instead of `--machine`, so nothing is written to Claude Code's
 * settings. Its settings dialog has one optional field per model provider Notched can call (keys are sensitive). Claude
 * Code stores them and hands each to hook processes as CLAUDE_PLUGIN_OPTION_<OPTION>.
 */
export const PLUGIN_HOOK_FLAG = "--plugin";
/**
 * The plugin's settings and the variable each one fills, for every provider in @notched/models' registry. The same
 * list is in scripts/release/plugin/options.mjs (the dialog's wording); a test keeps the two equal.
 */
export const PLUGIN_OPTIONS = {
  openrouter_api_key: "OPENROUTER_API_KEY",
  anthropic_api_key: "ANTHROPIC_API_KEY",
  openai_api_key: "OPENAI_API_KEY",
  gemini_api_key: "GEMINI_API_KEY",
  jev_api_key: "JEV_API_KEY",
  custom_base_url: "NOTCHED_CUSTOM_BASE_URL",
  custom_api_key: "NOTCHED_CUSTOM_API_KEY",
  hosted_token: "NOTCHED_HOSTED_TOKEN",
  hosted_url: "NOTCHED_HOSTED_URL",
} as const;
/** The plugin's on/off settings (booleans), by field. `auto_models` off: Notched never writes the model settings. */
export const PLUGIN_SWITCHES = { auto_models: "CLAUDE_PLUGIN_OPTION_AUTO_MODELS" } as const;

/** A switch from the plugin's settings; unset means its default. */
export function pluginSwitch(name: keyof typeof PLUGIN_SWITCHES, fallback: boolean, environment: NodeJS.ProcessEnv = process.env): boolean {
  const value = environment[PLUGIN_SWITCHES[name]]?.trim().toLowerCase();
  if (value === "false" || value === "0" || value === "no") return false;
  if (value === "true" || value === "1" || value === "yes") return true;
  return fallback;
}
export const PLUGIN_STATE_FILE = "notched.plugin.json";
export const PLUGIN_STATE_SCHEMA = "notched.plugin/1";

/**
 * Puts each key (or address) from the plugin's settings where Notched's model calls read it, unless that variable is
 * already set. Returns the names of the variables the plugin's settings hold. Values are never logged or written.
 */
export function usePluginKeys(environment: NodeJS.ProcessEnv = process.env): string[] {
  const held: string[] = [];
  for (const [option, variable] of Object.entries(PLUGIN_OPTIONS)) {
    const value = environment[`CLAUDE_PLUGIN_OPTION_${option.toUpperCase()}`]?.trim();
    if (!value) continue;
    held.push(variable);
    if (!environment[variable]?.trim()) environment[variable] = value;
  }
  return held;
}

/**
 * A plugin user never runs `notched install`, so the first hook run sets up Notched's per-machine defaults, each only
 * if missing: the Council and Supervisor settings shipped in the plugin, and the default edition. Without a key the
 * default is Light (the project's own checks, no model calls, no cost); with one, General's default (Standard).
 * Returns the files created.
 */
export async function ensurePluginDefaults(options: { pluginRoot: string; hasKey: boolean | (() => Promise<boolean>); environment?: NodeJS.ProcessEnv }): Promise<string[]> {
  const home = notchedHome(options.environment);
  const created: string[] = [];
  await mkdir(home, { recursive: true });
  for (const name of ["notched.council.json", "notched.supervisor.json"]) {
    const target = join(home, name);
    if (await exists(target)) continue;
    try {
      await copyFile(join(options.pluginRoot, name), target);
      created.push(target);
    } catch {
      // Not shipped in this plugin: Council and Supervisor report that they are not set up, as without an install.
    }
  }
  const profile = join(home, PROJECT_PROFILE_FILE);
  if (!(await exists(profile))) {
    const edition = await defaultEdition(join(options.pluginRoot, "apps", "claude-code-hook", "dist", "library-builtin"));
    // Asked after the settings above exist: whether the providers they name have their keys.
    const hasKey = typeof options.hasKey === "function" ? await options.hasKey() : options.hasKey;
    await writeFile(profile, projectProfileFileText(hasKey ? edition : { ...edition, intensityId: "light" }), "utf8");
    created.push(profile);
  }
  return created;
}

export interface PluginState {
  schema: typeof PLUGIN_STATE_SCHEMA;
  /** When a plugin hook last ran on this machine. */
  seenAt: string;
  /** Whether the plugin's settings held any key or address then (never the values). */
  keyInPluginSettings: boolean;
  /** Which variables the plugin's settings held then, by name (OPENROUTER_API_KEY, ANTHROPIC_API_KEY, ...). */
  pluginSettings: string[];
  /** Whether the plugin's settings let Notched choose models for the user's keys (absent in older records: yes). */
  autoModels?: boolean;
  /** The plugin's folder, so the command and the dashboard can find the plugin's files. */
  pluginRoot: string;
  /** The user has seen the first session's hello on this machine. */
  welcomed?: boolean;
}

/**
 * `/notched` runs as an ordinary command, outside the hooks, so it cannot see the plugin's settings. The hook leaves
 * what the command needs here. Written only when it changed, so most hook runs only read it.
 */
export async function recordPluginState(state: Omit<PluginState, "schema" | "seenAt">, at: Date, environment?: NodeJS.ProcessEnv): Promise<void> {
  const previous = await readPluginState(environment);
  const sameDay = previous && previous.seenAt.slice(0, 10) === at.toISOString().slice(0, 10);
  if (previous && sameDay && previous.pluginSettings.join() === state.pluginSettings.join() && previous.autoModels === state.autoModels && previous.pluginRoot === state.pluginRoot && (previous.welcomed || !state.welcomed)) return;
  const path = join(notchedHome(environment), PLUGIN_STATE_FILE);
  await mkdir(notchedHome(environment), { recursive: true });
  await writeFile(path, `${JSON.stringify({ schema: PLUGIN_STATE_SCHEMA, seenAt: at.toISOString(), ...(previous?.welcomed ? { welcomed: true } : {}), ...state }, null, 2)}\n`, "utf8");
}

export async function readPluginState(environment?: NodeJS.ProcessEnv): Promise<PluginState | undefined> {
  try {
    const value = JSON.parse(await readFile(join(notchedHome(environment), PLUGIN_STATE_FILE), "utf8")) as PluginState;
    if (!(value?.schema === PLUGIN_STATE_SCHEMA && typeof value.keyInPluginSettings === "boolean" && typeof value.pluginRoot === "string" && typeof value.seenAt === "string")) return undefined;
    // Written before the plugin took every provider's key: only the OpenRouter key existed then.
    const pluginSettings = Array.isArray(value.pluginSettings) ? value.pluginSettings.filter((item): item is string => typeof item === "string") : value.keyInPluginSettings ? ["OPENROUTER_API_KEY"] : [];
    return { ...value, pluginSettings };
  } catch {
    return undefined;
  }
}

/** How recently a plugin hook must have run for the plugin to count as connected (its record is refreshed daily). */
export const PLUGIN_RECENT_MS = 14 * 24 * 60 * 60_000;

/** Whether the plugin's hooks have run on this machine recently: then Claude Code is connected through the plugin. */
export function pluginInUse(state: PluginState | undefined, now: number = Date.now()): state is PluginState {
  return state !== undefined && now - Date.parse(state.seenAt) < PLUGIN_RECENT_MS;
}

/**
 * Where a provider setting comes from in the plugin's hook runs, for screens and commands that run outside them. The
 * hook fills a variable from the plugin's settings only when the environment does not already set it, so the
 * environment still wins; otherwise the plugin's value is used before any .env.local file. Names only, never values.
 */
export function sourceWithPlugin<S extends string>(source: S, variable: string, state: PluginState | undefined): S | "plugin" {
  return source !== "environment" && pluginInUse(state) && state.pluginSettings.includes(variable) ? "plugin" : source;
}

/** Told once per session when both the plugin and `notched install` are present; the plugin stays out of the way. */
export const PLUGIN_DUPLICATE_MESSAGE =
  "Notched is installed twice on this machine: as a Claude Code plugin and with `notched install`. The installed hooks keep running and the plugin stays inactive, so nothing runs twice. To use only the plugin, run `notched install --remove`; to use only the installed hooks, remove the plugin with /plugin.";

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}
