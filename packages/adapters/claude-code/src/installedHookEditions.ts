// Which editions Claude Code runs on this machine, as the installed hook itself says (`--check-editions`). Callers
// (Desktop, `notched doctor`) ask the installed hook instead of judging with their own copy of the code: projects run
// the installed hook, which can be an older build, so asking it is the only way what they show is what runs.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { INSTALLED_HOOK_FILE, installedHookDir } from "./machineInstall.js";
import { readPluginState } from "./pluginSetup.js";

const SCHEMA = "notched.hook-edition-check/1";
const TIMEOUT_MS = 15_000;

export interface HookEditionCheck {
  profileId: string;
  version: string;
  editionId: string;
  runs: boolean;
  reason?: string;
  notes?: string[];
}

/**
 * ok: the hook answered for every edition. not-installed: Notched is not connected to Claude Code, so nothing runs.
 * outdated: the installed hook is older than this check and cannot say; updating it fixes that.
 * failed: the hook could not be asked.
 */
export type HookEditionsView =
  | { state: "ok"; editions: HookEditionCheck[] }
  | { state: "not-installed" | "outdated" | "failed"; message: string; editions: [] };

export function editionKey(profileId: string, version: string, editionId: string): string {
  return `${profileId}@${version}/${editionId}`;
}

/** One plain line for an edition, or undefined when it runs. */
export function cannotRunLine(view: HookEditionsView, profileId: string, version: string, editionId: string): string | undefined {
  if (view.state !== "ok") return view.message;
  const check = view.editions.find((item) => editionKey(item.profileId, item.version, item.editionId) === editionKey(profileId, version, editionId));
  if (!check) return "Claude Code's hook did not report this Profile, so Notched cannot say whether it runs.";
  return check.runs ? undefined : `Claude Code can't run this Profile here: ${check.reason ?? "no reason given"}`;
}

/** The hook Claude Code runs: the one `notched install` copied, else the plugin's (as its hook last reported). */
async function connectedHookFile(environment: NodeJS.ProcessEnv): Promise<string | undefined> {
  const installed = join(installedHookDir(environment), INSTALLED_HOOK_FILE);
  if (existsSync(installed)) return installed;
  const plugin = await readPluginState(environment);
  const fromPlugin = plugin ? join(plugin.pluginRoot, "apps", "claude-code-hook", "dist", "hook.mjs") : undefined;
  return fromPlugin && existsSync(fromPlugin) ? fromPlugin : undefined;
}

/**
 * Asks the installed hook which library editions it runs for `projectRoot`. `libraryDir` replaces the installed-Profile
 * folder, to check a Profile before it is installed.
 */
export async function askInstalledHookEditions(input: { projectRoot: string; libraryDir?: string }, environment: NodeJS.ProcessEnv = process.env): Promise<HookEditionsView> {
  const hook = await connectedHookFile(environment);
  if (!hook) {
    return { state: "not-installed", message: "Notched is not connected to Claude Code on this machine, so no Profile runs there yet.", editions: [] };
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (view: HookEditionsView) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(view);
    };
    const failed = (reason: string): HookEditionsView => ({ state: "failed", message: `Notched could not ask Claude Code's hook which Profiles it runs: ${reason}`, editions: [] });
    // Inside Desktop's Electron app, process.execPath is the app itself; ELECTRON_RUN_AS_NODE makes it run the hook as
    // plain Node (and plain Node ignores the variable).
    const child = spawn(process.execPath, [hook, "--check-editions"], { env: { ...environment, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, TIMEOUT_MS);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    // A hook that exits before reading its input must not crash the caller.
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => finish(failed(error.message)));
    child.on("close", (code) => {
      try {
        const value = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? "") as { schema?: unknown; editions?: unknown };
        if (value.schema === SCHEMA && Array.isArray(value.editions)) return finish({ state: "ok", editions: value.editions as HookEditionCheck[] });
      } catch {
        // Not an answer; see below.
      }
      if (timedOut) return finish(failed(`it did not answer within ${TIMEOUT_MS / 1000} s`));
      // A hook from before this check rejects the flag ("Unknown argument"), or treats it as an empty hook call.
      const older = /unknown argument '--check-editions'/i.test(stderr) || (code === 0 && stdout.trim() === "" && stderr.trim() === "");
      if (older) return finish({ state: "outdated", message: "The Claude Code hook installed on this machine is older than this version of Notched and cannot say which Profiles it runs. Update it (Connections in Desktop, or `notched install --yes`; `pnpm notched install --yes` in Notched's source repository).", editions: [] });
      finish(failed(stderr.trim().split(/\r?\n/)[0]?.slice(0, 300) || `it exited with code ${code ?? "unknown"} and no answer`));
    });
    child.stdin.end(JSON.stringify(input));
  });
}
