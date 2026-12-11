// Connections: which coding agents Notched is connected to on this machine, and the one-button Connect / Update /
// Disconnect for Claude Code. It runs the same code as `pnpm notched install` (planInstall, applyInstall): a plan is
// shown first, stored behind a single-use token, and applied only with { token, confirm: true }.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { applyInstall, installedHookDir, notchedInstallStatus, planInstall, pluginInUse, readHookCrashes, readPluginState, sourceWithPlugin, type InstallPlan, type PluginState } from "@notched/adapter-claude-code";
import { notchedHome } from "@notched/home";
import { describeProviderSettings, loadProviderEnvironment, PROVIDERS, providerReady, type ProviderId } from "@notched/models";
import { loadCouncilConfig } from "@notched/council";
import { loadSupervisorConfig } from "@notched/supervisor";
import { forgetHookEditions } from "./hookEditions.js";
import type { RouteHelpers, ScreenRoutes } from "./routes.js";

/** "plugin": connected through the Notched plugin for Claude Code, which Claude Code manages (no Connect or Disconnect here). */
export type ClaudeCodeStatus = "connected" | "update" | "plugin" | "not-connected";
export type ConnectionAction = "connect" | "update" | "disconnect";

export interface ConnectionsView {
  agents: Array<
    | { id: "claude-code"; name: string; status: ClaudeCodeStatus; projectHasOwnHooks: boolean; projectHooksMissFailures: boolean; built: boolean; updateReason: string | null; crashes: HookCrashesView;
        /** The plugin is in use as well as `notched install`: the installed hooks run and the plugin steps aside. */
        pluginToo: boolean }
    | { id: "codex"; name: string; status: "not-supported"; text: string }
  >;
  keys: { openrouter: "environment" | "project" | "machine" | "plugin" | "missing"; jev: "environment" | "project" | "machine" | "plugin" | "missing" };
  /** Providers Council's members or Supervisor use whose key (or, for a custom provider, address) is not set. */
  missingKeys: Array<{ provider: string; variable: string; usedBy: string[] }>;
  notchedHome: string;
  keyFile: string;
}

/** Hook crashes recorded in this project (`.notched/claude-code/crashes/hook.jsonl`); Claude Code carried on each time. */
export interface HookCrashesView {
  count: number;
  days: number;
  latestAt: string | null;
  /** "<name>: <message>", already shortened and stripped of secrets when it was recorded. */
  latestError: string | null;
}

const PREVIEW_KIND = "connections";
/** Shown with a Connect or Update preview while the plugin is in use: both at once means the plugin steps aside. */
export const PLUGIN_ALREADY_CONNECTED = "The Notched plugin for Claude Code is already connected. Connecting here as well makes the plugin step aside, and the hooks added here run instead; keep one of the two.";
const ACTIONS = new Set<ConnectionAction>(["connect", "update", "disconnect"]);

async function readSourceHash(path: string): Promise<string | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof value === "object" && value !== null && typeof (value as { sourceHash?: unknown }).sourceHash === "string") {
      return (value as { sourceHash: string }).sourceHash;
    }
  } catch {
    // Missing or unreadable: no hash to compare.
  }
  return undefined;
}

async function exists(path: string): Promise<boolean> {
  try {
    await readFile(path);
    return true;
  } catch {
    return false;
  }
}

export async function readConnections(projectRoot: string, notchedRoot: string): Promise<ConnectionsView> {
  const distDir = join(notchedRoot, "apps", "claude-code-hook", "dist");
  const [install, keys, built, builtHash, installedHash, crashes, pluginState] = await Promise.all([
    notchedInstallStatus(projectRoot),
    describeProviderSettings(projectRoot),
    exists(join(distDir, "hook.mjs")),
    readSourceHash(join(distDir, "hook-build.json")),
    readSourceHash(join(installedHookDir(), "hook-build.json")),
    readHookCrashes(join(projectRoot, ".notched", "claude-code")),
    readPluginState(),
  ]);
  const plugin = pluginInUse(pluginState);
  let status: ClaudeCodeStatus = install.machine === "none" && plugin ? "plugin" : "not-connected";
  let updateReason: string | null = null;
  if (install.machine === "current") status = "connected";
  if (install.machine === "outdated") {
    status = "update";
    updateReason = "The hooks in Claude Code's settings come from an older version of Notched.";
  } else if (install.machine === "current" && builtHash && installedHash && builtHash !== installedHash) {
    status = "update";
    updateReason = "A newer build of Notched's hook is ready; your projects still run the older one.";
  }
  const home = notchedHome();
  return {
    agents: [
      { id: "claude-code", name: "Claude Code", status, projectHasOwnHooks: install.projectHasOwnHooks, projectHooksMissFailures: install.projectHooksMissFailures === true, built, updateReason, pluginToo: install.machine !== "none" && plugin,
        crashes: { count: crashes.count, days: crashes.days, latestAt: crashes.latest?.at ?? null, latestError: crashes.latest ? `${crashes.latest.error.name}: ${crashes.latest.error.message}` : null } },
      { id: "codex", name: "Codex", status: "not-supported", text: "Notched can't supervise Codex yet." },
    ],
    keys: { openrouter: sourceWithPlugin(keys.OPENROUTER_API_KEY, "OPENROUTER_API_KEY", pluginState), jev: sourceWithPlugin(keys.JEV_API_KEY, "JEV_API_KEY", pluginState) },
    missingKeys: await missingProviderKeys(projectRoot, pluginState),
    notchedHome: home,
    keyFile: join(home, ".env.local"),
  };
}

/**
 * Which providers the settings in use need but cannot reach (no key, or no address for a custom provider). Triage
 * models are left out: Council tries them in order and plans anyway when none answers. Never reads key values out.
 */
export async function missingProviderKeys(projectRoot: string, pluginState?: PluginState): Promise<ConnectionsView["missingKeys"]> {
  const needs = new Map<ProviderId, Set<string>>();
  const need = (provider: ProviderId, who: string) => needs.set(provider, (needs.get(provider) ?? new Set()).add(who));
  const council = await loadCouncilConfig(projectRoot).catch(() => undefined);
  for (const member of council?.members ?? []) need(member.provider, "Council");
  const supervisor = await loadSupervisorConfig(projectRoot).catch(() => undefined);
  if (supervisor) need(supervisor.provider, "Supervisor");
  if (needs.size === 0) return [];
  const env = await loadProviderEnvironment(projectRoot);
  // Settings the plugin holds count as set: its hooks receive them from Claude Code. Only the names are known here.
  if (pluginInUse(pluginState)) for (const name of pluginState.pluginSettings) (env as Record<string, string | undefined>)[name] ??= "held by the plugin";
  return [...needs]
    .filter(([provider]) => !providerReady(provider, env))
    .map(([provider, users]) => ({ provider: PROVIDERS[provider].name, variable: PROVIDERS[provider].keyRequired ? PROVIDERS[provider].keyVariable : PROVIDERS[provider].extraVariables[0] ?? PROVIDERS[provider].keyVariable, usedBy: [...users] }));
}

/** Plain sentences for everything a plan would change. */
export function describePlan(plan: InstallPlan, action: ConnectionAction): string[] {
  const lines: string[] = [];
  const settingsChanges = plan.settingsAfter !== plan.settingsBefore;
  if (action === "disconnect") {
    lines.push(settingsChanges
      ? `${plan.settingsPath}: Notched's hooks are removed (${plan.replacedEntries} entries). Other settings and other tools' hooks are kept, and a backup of the file is saved first.`
      : `${plan.settingsPath}: no Notched hooks to remove; nothing changes.`);
    lines.push("Notched's folder (keys, settings, Profile choices) is left as it is.");
    return lines;
  }
  if (settingsChanges) {
    lines.push(plan.replacedEntries > 0
      ? `${plan.settingsPath}: Notched's hooks are replaced (${plan.replacedEntries} older entries). Other settings and other tools' hooks are kept, and a backup of the file is saved first.`
      : `${plan.settingsPath}: Notched's hooks are added for every project. Other settings and other tools' hooks are kept${plan.settingsBefore === undefined ? "" : ", and a backup of the file is saved first"}.`);
  } else {
    lines.push(`${plan.settingsPath}: already set up; the hooks stay as they are.`);
  }
  if (plan.hookCopy) lines.push(`${plan.hookCopy.to}: the built hook is copied here from this Notched checkout. This copy is what runs in your projects.`);
  for (const file of plan.machineFiles) {
    if (file.action === "create") lines.push(`${file.path}: created with Notched's defaults.`);
  }
  for (const warning of plan.duplicateWarnings) lines.push(warning);
  return lines;
}

function parseAction(value: unknown, helpers: RouteHelpers): ConnectionAction {
  if (typeof value !== "string" || !ACTIONS.has(value as ConnectionAction)) throw helpers.fail(400, "action must be connect, update, or disconnect.");
  return value as ConnectionAction;
}

export const connectionRoutes: ScreenRoutes = async (url, method, request, response, helpers) => {
  if (url.pathname === "/api/connections" && method === "GET") {
    helpers.sendJson(response, 200, await readConnections(helpers.projectRoot, helpers.notchedRoot));
    return true;
  }
  if (url.pathname === "/api/connections/preview" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const action = parseAction(record["action"], helpers);
    let plan: InstallPlan;
    try {
      plan = await planInstall({ remove: action === "disconnect", projectRoot: helpers.projectRoot, repoRoot: helpers.notchedRoot });
    } catch (error) {
      throw helpers.fail(409, error instanceof Error ? error.message : String(error));
    }
    const token = helpers.previews.remember(PREVIEW_KIND, { action, plan });
    const changes = describePlan(plan, action);
    if (action !== "disconnect" && pluginInUse(await readPluginState())) changes.push(PLUGIN_ALREADY_CONNECTED);
    helpers.sendJson(response, 200, { token, action, changes });
    return true;
  }
  if (url.pathname === "/api/connections/apply" && method === "POST") {
    const body = await helpers.readJsonBody(request);
    const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    if (record["confirm"] !== true) throw helpers.fail(400, "Connecting requires an explicit confirm:true after a preview.");
    const token = record["token"];
    if (typeof token !== "string" || token.length === 0) throw helpers.fail(400, "The preview token is required.");
    const pending = helpers.previews.take(PREVIEW_KIND, token) as { action: ConnectionAction; plan: InstallPlan } | undefined;
    if (!pending) throw helpers.fail(400, "Unknown, expired, or already used preview token. Preview again.");
    let done: string[];
    try {
      done = await applyInstall(pending.plan);
      forgetHookEditions();
    } catch (error) {
      throw helpers.fail(409, error instanceof Error ? error.message : String(error));
    }
    helpers.sendJson(response, 200, { action: pending.action, done, connections: await readConnections(helpers.projectRoot, helpers.notchedRoot) });
    return true;
  }
  return false;
};
