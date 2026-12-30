import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Notched's per-machine folder. Install Notched once and every project uses it: provider keys (`.env.local`),
 * Council and Supervisor settings, the default edition, and per-project edition choices. A file in the project
 * itself always wins, so a team can still commit its own settings.
 *
 * `NOTCHED_HOME` moves the folder (tests, or a user who keeps it elsewhere). The default is `~/.notched`.
 */
export const NOTCHED_HOME_VARIABLE = "NOTCHED_HOME";

export function notchedHome(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment[NOTCHED_HOME_VARIABLE];
  return configured && configured.trim() ? resolve(configured) : join(homedir(), ".notched");
}

export type ConfigSource = "project" | "machine";

export interface FoundConfig {
  path: string;
  source: ConfigSource;
}

/** The project's own file when it exists, otherwise the one in Notched's per-machine folder, otherwise undefined. */
export function findConfigFile(projectRoot: string, fileName: string, environment: NodeJS.ProcessEnv = process.env): FoundConfig | undefined {
  const inProject = resolve(projectRoot, fileName);
  if (isFile(inProject)) return { path: inProject, source: "project" };
  const onMachine = join(notchedHome(environment), fileName);
  if (isFile(onMachine)) return { path: onMachine, source: "machine" };
  return undefined;
}

/**
 * One Profile's own model settings on this machine (`<home>/profile-settings/<profileId>.json`), layered over the
 * machine's Council and Supervisor settings when that Profile runs. Undefined for an id that is not a Profile id (the
 * id becomes a file name, so nothing else gets a path).
 */
export const PROFILE_SETTINGS_FOLDER = "profile-settings";
const PROFILE_ID = /^[a-z][a-z0-9._-]{0,127}$/;

export function profileSettingsPath(profileId: string, environment: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!PROFILE_ID.test(profileId)) return undefined;
  return join(notchedHome(environment), PROFILE_SETTINGS_FOLDER, `${profileId}.json`);
}

export const PROFILE_SETTINGS_SCHEMA = "notched.profile-settings/1";

/**
 * That file's sections with its path, or undefined when the Profile has no settings of its own. Each section is
 * checked by its own package (Council, Supervisor); this only checks the envelope. Throws when the file is unreadable
 * or not this format, so a broken file stops the step instead of being skipped.
 */
export async function readProfileSettings(profileId: string, environment: NodeJS.ProcessEnv = process.env): Promise<{ path: string; council?: unknown; supervisor?: unknown } | undefined> {
  const path = profileSettingsPath(profileId, environment);
  if (!path || !isFile(path)) return undefined;
  const text = await readFile(path, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path} must be a JSON object.`);
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== PROFILE_SETTINGS_SCHEMA) throw new Error(`${path}: schemaVersion must be '${PROFILE_SETTINGS_SCHEMA}'.`);
  const extra = Object.keys(record).filter((key) => !["schemaVersion", "council", "supervisor"].includes(key));
  if (extra.length) throw new Error(`${path}: ${extra.join(", ")} ${extra.length === 1 ? "is" : "are"} not permitted.`);
  return { path, ...(record.council !== undefined ? { council: record.council } : {}), ...(record.supervisor !== undefined ? { supervisor: record.supervisor } : {}) };
}

/** A stable key for a project folder on this machine (case-insensitive on Windows, forward slashes). */
export function projectKey(projectRoot: string): string {
  const path = resolve(projectRoot).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Folders that are not projects, where Notched installed for the machine stays out: the user's home folder itself, a
 * drive or file-system root, and Notched's own folder. A chat opened there is not project work: Notched would
 * otherwise send its prompts to Council and write run records into the home folder (which also holds ~/.notched).
 */
export function isNonProjectFolder(projectRoot: string, environment: NodeJS.ProcessEnv = process.env, home = homedir()): boolean {
  const folder = normalizeFolder(projectRoot);
  if (folder === normalizeFolder(home)) return true;
  if (normalizeFolder(dirname(resolve(projectRoot))) === folder) return true;
  const notched = normalizeFolder(notchedHome(environment));
  return folder === notched || folder.startsWith(`${notched}/`);
}

function normalizeFolder(path: string): string {
  const value = resolve(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** Claude Code's user-level settings folder (`CLAUDE_CONFIG_DIR`, default `~/.claude`), where `notched install` puts the hooks. */
export function claudeUserConfigDir(environment: NodeJS.ProcessEnv = process.env): string {
  const configured = environment.CLAUDE_CONFIG_DIR;
  return configured && configured.trim() ? resolve(configured) : join(homedir(), ".claude");
}

/**
 * What a path outside any project means to Notched installed for the machine: Claude Code's user-level settings file
 * (the hooks that supervise every project), or Notched's own folder (its settings, edition choices, Profiles, keys).
 * Undefined for anything else.
 */
export function machineNotchedPath(path: string, environment: NodeJS.ProcessEnv = process.env): "claude-user-settings" | "notched-home" | undefined {
  const target = normalizeFolder(path);
  const claude = normalizeFolder(claudeUserConfigDir(environment));
  if (target === `${claude}/settings.json` || target === `${claude}/settings.local.json`) return "claude-user-settings";
  const notched = normalizeFolder(notchedHome(environment));
  if (target === notched || target.startsWith(`${notched}/`)) return "notched-home";
  return undefined;
}

/**
 * The projects where Notched has run on this machine, for Desktop's Projects screen and `notched projects`. Each
 * project's own records stay in its `.notched/`; this index holds only the folder and when Notched last ran there,
 * never prompts or results.
 */
export const SEEN_PROJECTS_FILE = "seen-projects.json";
export const SEEN_PROJECTS_SCHEMA = "notched.seen-projects/1";
/** The index keeps the most recent projects only, so it never grows without bound. */
export const SEEN_PROJECTS_LIMIT = 200;

export interface SeenProject {
  path: string;
  lastRunAt: string;
}

export async function readSeenProjects(environment: NodeJS.ProcessEnv = process.env): Promise<SeenProject[]> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(notchedHome(environment), SEEN_PROJECTS_FILE), "utf8"));
  } catch {
    return [];
  }
  if (typeof value !== "object" || value === null || (value as { schemaVersion?: unknown }).schemaVersion !== SEEN_PROJECTS_SCHEMA) return [];
  const projects = (value as { projects?: unknown }).projects;
  if (typeof projects !== "object" || projects === null) return [];
  return Object.values(projects)
    .filter((item): item is SeenProject => typeof item === "object" && item !== null && typeof (item as SeenProject).path === "string" && typeof (item as SeenProject).lastRunAt === "string")
    .map((item) => ({ path: item.path, lastRunAt: item.lastRunAt }))
    .sort((a, b) => b.lastRunAt.localeCompare(a.lastRunAt));
}

/**
 * Notes that Notched ran in a project now. Best effort: two hook processes writing at the same moment can lose one
 * timestamp, which the next prompt corrects; a failure never affects the run.
 */
export async function recordProjectSeen(projectRoot: string, at: Date = new Date(), environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  try {
    const home = notchedHome(environment);
    const current = await readSeenProjects(environment);
    const projects: Record<string, SeenProject> = {};
    for (const item of current) projects[projectKey(item.path)] = item;
    projects[projectKey(projectRoot)] = { path: resolve(projectRoot), lastRunAt: at.toISOString() };
    const kept = Object.entries(projects).sort(([, a], [, b]) => b.lastRunAt.localeCompare(a.lastRunAt)).slice(0, SEEN_PROJECTS_LIMIT);
    for (const key of Object.keys(projects)) if (!kept.some(([keptKey]) => keptKey === key)) delete projects[key];
    await mkdir(home, { recursive: true });
    const target = join(home, SEEN_PROJECTS_FILE);
    const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ schemaVersion: SEEN_PROJECTS_SCHEMA, projects }, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  } catch {
    // Best effort only.
  }
}
export * from "./projectNotes.js";
export * from "./approvals.js";
export * from "./power.js";
