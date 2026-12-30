import { notchedInstallStatus } from "@notched/adapter-claude-code";
import { notchedIsOn, powerLine, switchNotched } from "@notched/home";
import { hookProjectRoot } from "./machine.js";

/** The user's whole message is the switch: "notched off", "notched on", or the plugin's /notched:off and /notched:on. */
export function switchAsked(prompt: string): boolean | undefined {
  const asked = /^(?:\/notched:|notched\s+)(on|off)[.!]?$/i.exec(prompt.trim())?.[1]?.toLowerCase();
  return asked === undefined ? undefined : asked === "on";
}

/**
 * The on/off switch, before anything else the hook does. A message that is only the switch is answered here and never
 * reaches the agent, so it costs nothing. While Notched is off every event passes untouched; a session's start says so
 * once, so nobody takes silence for a check. Returns undefined when Notched is on and has work to do, else what to print.
 */
export async function powerAnswer(stdin: string, options: { plugin: boolean }): Promise<string | undefined> {
  let input: { hook_event_name?: unknown; prompt?: unknown } | null;
  try { input = JSON.parse(stdin.replace(/^\uFEFF/, "")) as typeof input; } catch { input = null; }
  const event = input?.hook_event_name;
  const asked = event === "UserPromptSubmit" && typeof input?.prompt === "string" ? switchAsked(input.prompt) : undefined;
  if (asked === undefined && (await notchedIsOn())) return undefined;
  // Installed both ways, the plugin steps aside for the other one, which answers.
  if (options.plugin) {
    const status = await notchedInstallStatus(hookProjectRoot(stdin));
    if (status.machine !== "none" || status.projectHasOwnHooks) return "";
  }
  if (asked !== undefined) {
    await switchNotched(asked);
    return JSON.stringify({ decision: "block", reason: `${powerLine(asked)}${asked ? "" : " To switch it on, send: notched on"}` });
  }
  return event === "SessionStart" ? JSON.stringify({ systemMessage: `${powerLine(false)} To switch it on, send: notched on` }) : "";
}
