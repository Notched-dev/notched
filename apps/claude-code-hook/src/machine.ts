import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { ensurePluginDefaults, notchedInstallStatus, PLUGIN_DUPLICATE_MESSAGE, pluginSwitch, readPluginState, recordPluginState, usePluginKeys } from "@notched/adapter-claude-code";
import { resolveProjectChecks } from "@notched/checks";
import { validateCouncilConfig } from "@notched/council";
import { findConfigFile, isNonProjectFolder } from "@notched/home";
import { loadProviderEnvironment, providerReady, type ProviderId } from "@notched/models";
import { applyAutoModels } from "@notched/picker";
import { validateSupervisorConfig } from "@notched/supervisor";

/**
 * Run as a Claude Code plugin (`--plugin`): takes the key from the plugin's settings, steps aside where Notched is also
 * installed with `notched install` (saying so once per session) or where the project has its own Notched hooks, and
 * on a session's start or a prompt sets up the per-machine defaults a plugin user never installed. Returns true when
 * the hook should do nothing more; `say` receives a JSON answer for Claude Code (the duplicate notice, or the hello).
 */
export async function pluginStepsAside(stdin: string, say: (json: string) => void, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const pluginSettings = usePluginKeys(environment);
  const root = hookProjectRoot(stdin, environment);
  const event = hookEventName(stdin);
  const status = await notchedInstallStatus(root, environment);
  if (status.machine !== "none") {
    if (event === "SessionStart") say(JSON.stringify({ systemMessage: PLUGIN_DUPLICATE_MESSAGE }));
    return true;
  }
  if (!root || isNonProjectFolder(root) || status.projectHasOwnHooks) return true;
  if (event === "SessionStart" || event === "UserPromptSubmit") {
    // The plugin's root: CLAUDE_PLUGIN_ROOT, else three folders up from this bundle (apps/claude-code-hook/dist).
    const pluginRoot = environment.CLAUDE_PLUGIN_ROOT?.trim() || join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    // Models that follow the keys (unless switched off in the plugin's settings, or the user's own settings are there).
    const autoModels = pluginSwitch("auto_models", true, environment);
    if (autoModels) await applyAutoModels({ environment, projectRoot: root, templateRoot: pluginRoot });
    await ensurePluginDefaults({ pluginRoot, hasKey: () => modelSettingsReady(root, environment), environment });
    const welcome = event === "SessionStart" && !(await readPluginState(environment))?.welcomed;
    await recordPluginState({ keyInPluginSettings: pluginSettings.length > 0, pluginSettings, autoModels, pluginRoot, ...(welcome ? { welcomed: true } : {}) }, new Date(), environment);
    if (welcome) say(JSON.stringify({ systemMessage: await welcomeMessage(root) }));
  }
  return false;
}

/** Said once per machine, at the plugin's first session: without it, a user whose checks pass never sees Notched. */
async function welcomeMessage(root: string): Promise<string> {
  const found = await resolveProjectChecks(root).then((value) => value?.config.checks ?? [], () => "unreadable" as const);
  const here = found === "unreadable"
    ? "When Claude says it is done, Notched first runs the project's own checks. This project's notched.config.json cannot be read, so fix that file first."
    : found.length > 0
      ? `When Claude says it is done here, Notched first runs ${found.map((check) => check.command.join(" ")).join(" and ")}. If that fails, Claude goes back to work.`
      : "When Claude says it is done, Notched first runs the project's own tests and type check. It found none in this project, so there is nothing to check here yet.";
  return `Notched is on. ${here} More: /notched:status`;
}

/**
 * Whether every provider Council's members and Supervisor are set to use (any provider, not only OpenRouter) has its
 * key or address here, the plugin's settings included. Decides Light or Standard on first use.
 */
async function modelSettingsReady(root: string, environment: NodeJS.ProcessEnv): Promise<boolean> {
  const providers = new Set<ProviderId>();
  try {
    const council = findConfigFile(root, "notched.council.json", environment);
    const config = council ? validateCouncilConfig(JSON.parse(await readFile(council.path, "utf8"))).config : undefined;
    const supervisorFile = findConfigFile(root, "notched.supervisor.json", environment);
    const supervisor = supervisorFile ? validateSupervisorConfig(JSON.parse(await readFile(supervisorFile.path, "utf8"))).config : undefined;
    for (const member of config?.members ?? []) providers.add(member.provider);
    if (supervisor) providers.add(supervisor.provider);
  } catch {
    return false;
  }
  if (providers.size === 0) return false;
  const env = await loadProviderEnvironment(root, environment);
  return [...providers].every((provider) => providerReady(provider, env));
}

function hookEventName(stdin: string): string | undefined {
  try {
    const value: unknown = JSON.parse(stdin);
    return isRecord(value) && typeof value.hook_event_name === "string" ? value.hook_event_name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Notched installed for the machine (`notched install`) runs from Claude Code's user-level settings with
 * `--machine`. A project can still have its own Notched hooks (the older per-project install). Claude Code then runs
 * both for every event, which starts two runs per prompt and makes two processes write the same state files at once.
 * In such a project the machine hooks step aside and the project's own hooks decide.
 */
export async function projectHasOwnNotchedHooks(projectRoot: string): Promise<boolean> {
  return (await notchedInstallStatus(projectRoot)).projectHasOwnHooks;
}

/** The project folder Claude Code reported for this hook event, if the input says. */
/**
 * The project the session belongs to. Claude Code passes it as CLAUDE_PROJECT_DIR; the input's `cwd` is only the
 * shell's current folder, which moves when the agent changes directory (seen live: after `cd apps/desktop`, the
 * step-aside check missed the project's own hooks and both sets ran). The rest of the hook already uses the same rule.
 */
export function hookProjectRoot(stdin: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromClaude = environment.CLAUDE_PROJECT_DIR;
  if (fromClaude && fromClaude.trim()) return fromClaude;
  try {
    const value: unknown = JSON.parse(stdin);
    return isRecord(value) && typeof value.cwd === "string" && value.cwd ? value.cwd : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the hook input is a prompt (UserPromptSubmit). */
export function isPromptEvent(stdin: string): boolean {
  try {
    const value: unknown = JSON.parse(stdin);
    return isRecord(value) && value.hook_event_name === "UserPromptSubmit";
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
