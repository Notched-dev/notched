import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { claudeUserConfigDir } from "@notched/home";
import { isRecord } from "./hookInput.js";

/**
 * One answer, used everywhere, to "is Notched installed, and where?": `notched install`, `notched doctor`, the hook's
 * step-aside check, and Desktop. Notched's hook commands are recognized by these markers in their command line.
 */
/** `notched-hook` is the installed copy (`~/.notched/hook/notched-hook.mjs`); the others are source and build paths. */
export const NOTCHED_HOOK_MARKERS = ["hookEntry", "claude-code-hook", "notched-hook"] as const;
/** Machine-installed hooks carry this flag; they step aside where a project has its own Notched hooks. */
export const MACHINE_HOOK_FLAG = "--machine";

/** Notched's hook commands in one parsed Claude Code settings object. */
export function notchedHookCommands(settings: unknown): string[] {
  const commands: string[] = [];
  if (!isRecord(settings) || !isRecord(settings.hooks)) return commands;
  for (const entries of Object.values(settings.hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
      for (const hook of entry.hooks) {
        if (isRecord(hook) && typeof hook.command === "string" && isNotchedHookCommand(hook.command)) commands.push(hook.command);
      }
    }
  }
  return commands;
}

export function isNotchedHookCommand(command: string): boolean {
  return NOTCHED_HOOK_MARKERS.some((marker) => command.includes(marker));
}

/** The hook events that carry a Notched command in a settings file; none when it is missing or not valid JSON. */
export async function notchedHookEventsInFile(path: string): Promise<string[]> {
  try {
    const settings: unknown = JSON.parse((await readFile(path, "utf8")).replace(/^﻿/, ""));
    if (!isRecord(settings) || !isRecord(settings.hooks)) return [];
    return Object.entries(settings.hooks)
      .filter(([, entries]) => Array.isArray(entries) && entries.some((entry) => isRecord(entry) && Array.isArray(entry.hooks) && entry.hooks.some((hook) => isRecord(hook) && typeof hook.command === "string" && isNotchedHookCommand(hook.command))))
      .map(([event]) => event);
  } catch {
    return [];
  }
}

/** Notched's hook commands in a settings file; none when it is missing or not valid JSON. */
export async function notchedHookCommandsInFile(path: string): Promise<string[]> {
  try {
    return notchedHookCommands(JSON.parse((await readFile(path, "utf8")).replace(/^﻿/, "")));
  } catch {
    return [];
  }
}

export interface NotchedInstallStatus {
  /** Notched's hooks in Claude Code's user-level settings (installed for every project). */
  machine: "none" | "current" | "outdated";
  /** The project has its own Notched hooks (the older per-project install); there, those decide. */
  projectHasOwnHooks: boolean;
  /** The project's own Notched hooks have no PostToolUseFailure hook, so failed calls go unseen there. */
  projectHooksMissFailures?: true;
}

export async function notchedInstallStatus(projectRoot: string | undefined, environment: NodeJS.ProcessEnv = process.env): Promise<NotchedInstallStatus> {
  const dir = claudeUserConfigDir(environment);
  const machineCommands = [...(await notchedHookCommandsInFile(join(dir, "settings.json"))), ...(await notchedHookCommandsInFile(join(dir, "settings.local.json")))];
  // An install from before failed calls were observed has no PostToolUseFailure hook: it is outdated too.
  const failureEvents = [...(await notchedHookEventsInFile(join(dir, "settings.json"))), ...(await notchedHookEventsInFile(join(dir, "settings.local.json")))];
  const machine = machineCommands.length === 0 ? "none" : machineCommands.every((command) => command.includes(MACHINE_HOOK_FLAG)) && failureEvents.includes("PostToolUseFailure") ? "current" : "outdated";
  let projectHasOwnHooks = false;
  const projectEvents: string[] = [];
  if (projectRoot) {
    for (const file of ["settings.json", "settings.local.json"]) {
      if ((await notchedHookCommandsInFile(join(projectRoot, ".claude", file))).length > 0) projectHasOwnHooks = true;
      projectEvents.push(...(await notchedHookEventsInFile(join(projectRoot, ".claude", file))));
    }
  }
  return { machine, projectHasOwnHooks, ...(projectHasOwnHooks && !projectEvents.includes("PostToolUseFailure") ? { projectHooksMissFailures: true as const } : {}) };
}
