import { createHash, randomUUID } from "node:crypto";
import { copyFile, cp, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeUserConfigDir, notchedHome } from "@notched/home";
import { isNotchedHookCommand, MACHINE_HOOK_FLAG, notchedHookCommandsInFile } from "./install.js";
import { listLibrary, projectProfileFileText, PROJECT_PROFILE_FILE } from "@notched/profiles";

/**
 * `notched install`: set Notched up once for this machine, instead of once per project.
 *
 * - Claude Code's user-level settings (`~/.claude/settings.json`) get Notched's hooks, so they run in every project.
 *   Other settings and other tools' hooks are kept; earlier Notched hooks in that file are replaced, not duplicated.
 * - Notched's per-machine folder (`~/.notched`) gets the default Council and Supervisor settings and the default
 *   edition, unless they already exist. Provider keys are never written: the user adds them to `~/.notched/.env.local`.
 *
 * Used by the CLI (`notched install`) and Desktop's Connections screen. Nothing is written without a confirm; the
 * plan is shown first. A settings file that changed after it was read is not
 * overwritten, and the previous file is kept as a backup.
 */
/** The Notched checkout this code runs from (packages/adapters/claude-code/src -> repository root). */
function defaultRepoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
}
/** What a new machine starts on: General at Standard. The version is the newest built-in one (see defaultEdition). */
export const DEFAULT_EDITION = { profileId: "general", version: "1.1", intensityId: "standard" } as const;

/**
 * The default Profile for a new machine: the newest built-in version of General, at Standard. A machine that
 * already has a default keeps it (published versions are immutable, and moving a machine is the user's choice);
 * only a new one starts on the newest. Falls back to DEFAULT_EDITION when the built-in library cannot be read.
 */
export async function defaultEdition(builtInDir?: string): Promise<{ profileId: string; version: string; intensityId: string }> {
  try {
    const listing = await listLibrary({ ...(builtInDir ? { builtInDir } : {}), libraryDir: join(builtInDir ?? ".", "__no_installed_profiles__") });
    const versions = listing.all.filter((entry) => entry.source === "built-in" && entry.profileId === DEFAULT_EDITION.profileId).map((entry) => entry.version);
    const newest = versions.sort(compareVersions).at(-1);
    return newest ? { ...DEFAULT_EDITION, version: newest } : { ...DEFAULT_EDITION };
  } catch {
    return { ...DEFAULT_EDITION };
  }
}

function compareVersions(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
  return aMajor - bMajor || aMinor - bMinor;
}

export interface InstallPlan {
  settingsPath: string;
  settingsBefore: string | undefined;
  settingsAfter: string;
  /** Notched hook entries already in the user settings that the install replaces (or removes, with remove). */
  replacedEntries: number;
  machineFiles: Array<{ path: string; action: "create" | "keep"; from?: string; text?: string; edition?: { profileId: string; version: string; intensityId: string } }>;
  /** The built hook copied from the repository into Notched's folder; absent when removing. */
  hookCopy?: { from: string; to: string };
  /** Project-level Notched hooks that would make the hooks run twice in that project. */
  duplicateWarnings: string[];
}

export function claudeUserSettingsPath(environment: NodeJS.ProcessEnv = process.env): string {
  return join(claudeUserConfigDir(environment), "settings.json");
}

/**
 * Where the live hook runs from: a copy in Notched's per-machine folder, made by `install`. Rebuilding in the
 * repository (`pnpm build:hook`) never changes what runs in projects until the next install, so unfinished work in a
 * shared tree cannot go live by accident. The copy carries the built-in Profiles it needs (`library-builtin/`).
 */
export function installedHookDir(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), "hook");
}
export const INSTALLED_HOOK_FILE = "notched-hook.mjs";

/** The hooks Notched installs. Each hook process reads the project's edition, so no per-feature flags are needed. */
export function notchedHooks(hookFile = join(installedHookDir(), INSTALLED_HOOK_FILE)): Record<string, unknown[]> {
  const hook = hookFile.replaceAll("\\", "/");
  const protect = ' --protect ".env" --protect ".env.*"';
  // --machine: in a project with its own Notched hooks, these step aside so nothing runs twice.
  const command = (extra: string, timeout: number) => ({ type: "command", command: `node "${hook}" ${MACHINE_HOOK_FLAG}${extra}`, timeout });
  return {
    SessionStart: [{ hooks: [command("", 15)] }],
    UserPromptSubmit: [{ hooks: [command("", 60)] }],
    PreToolUse: [{ matcher: "Read|Write|Edit|MultiEdit|NotebookEdit|Bash", hooks: [command(protect, 15)] }],
    PostToolUse: [{ matcher: "*", hooks: [command("", 15)] }],
    // A failed call (a command that exits non-zero) comes here instead of PostToolUse.
    PostToolUseFailure: [{ matcher: "*", hooks: [command("", 15)] }],
    Stop: [{ hooks: [command(protect, 600)] }],
    SubagentStop: [{ hooks: [command("", 15)] }],
    SessionEnd: [{ hooks: [command("", 15)] }],
  };
}

/** Removes Notched's hook entries from a settings object and says how many were removed. Other hooks stay. */
export function withoutNotchedHooks(settings: Record<string, unknown>): { settings: Record<string, unknown>; removed: number } {
  if (!isRecord(settings.hooks)) return { settings, removed: 0 };
  let removed = 0;
  const hooks: Record<string, unknown> = {};
  for (const [event, entries] of Object.entries(settings.hooks)) {
    if (!Array.isArray(entries)) {
      hooks[event] = entries;
      continue;
    }
    const kept = entries.filter((entry) => {
      const ours = isRecord(entry) && Array.isArray(entry.hooks) && entry.hooks.some((hook) => isRecord(hook) && typeof hook.command === "string" && isNotchedHookCommand(hook.command));
      if (ours) removed++;
      return !ours;
    });
    if (kept.length > 0) hooks[event] = kept;
  }
  const next: Record<string, unknown> = { ...settings, hooks };
  if (Object.keys(hooks).length === 0) delete next.hooks;
  return { settings: next, removed };
}

export async function planInstall(options: { remove?: boolean; projectRoot?: string; environment?: NodeJS.ProcessEnv; repoRoot?: string } = {}): Promise<InstallPlan> {
  const environment = options.environment ?? process.env;
  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  if (!options.remove) await requireBuiltHook(repoRoot);
  const settingsPath = claudeUserSettingsPath(environment);
  const settingsBefore = await readRegularFile(settingsPath);
  let current: Record<string, unknown> = {};
  if (settingsBefore !== undefined && settingsBefore.trim()) {
    const parsed: unknown = JSON.parse(settingsBefore.replace(/^﻿/, ""));
    if (!isRecord(parsed)) throw new Error(`${settingsPath} is not a JSON object; refusing to change it.`);
    current = parsed;
  }
  const { settings: cleaned, removed } = withoutNotchedHooks(current);
  let next = cleaned;
  if (!options.remove) {
    const hooks: Record<string, unknown[]> = isRecord(cleaned.hooks) ? { ...(cleaned.hooks as Record<string, unknown[]>) } : {};
    for (const [event, entries] of Object.entries(notchedHooks(join(installedHookDir(environment), INSTALLED_HOOK_FILE)))) hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event]! : []), ...entries];
    next = { ...cleaned, hooks };
  }
  const settingsAfter = `${JSON.stringify(next, null, 2)}\n`;

  const home = notchedHome(environment);
  const machineFiles: InstallPlan["machineFiles"] = [];
  if (!options.remove) {
    for (const name of ["notched.council.json", "notched.supervisor.json"]) {
      const path = join(home, name);
      machineFiles.push((await readRegularFile(path)) !== undefined ? { path, action: "keep" } : { path, action: "create", from: join(repoRoot, name) });
    }
    const editionPath = join(home, PROJECT_PROFILE_FILE);
    const edition = await defaultEdition();
    machineFiles.push((await readRegularFile(editionPath)) !== undefined ? { path: editionPath, action: "keep" } : { path: editionPath, action: "create", text: projectProfileFileText(edition), edition });
  }

  const duplicateWarnings: string[] = [];
  if (options.projectRoot && !options.remove) {
    for (const file of ["settings.json", "settings.local.json"]) {
      const path = join(options.projectRoot, ".claude", file);
      if ((await notchedHookCommandsInFile(path)).length > 0) {
        duplicateWarnings.push(`${path} has its own Notched hooks. In that project they keep deciding and the machine hooks step aside (nothing runs twice). To use the machine setup there, remove the Notched entries from that file.`);
      }
    }
  }
  const hookCopy = options.remove ? undefined : { from: join(repoRoot, "apps", "claude-code-hook", "dist"), to: installedHookDir(environment) };
  return { settingsPath, settingsBefore, settingsAfter, replacedEntries: removed, machineFiles, duplicateWarnings, ...(hookCopy ? { hookCopy } : {}) };
}

async function requireBuiltHook(repoRoot: string): Promise<void> {
  await requireCurrentBuild(repoRoot);
  const path = join(repoRoot, "apps", "claude-code-hook", "dist", "hook.mjs");
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error("not a regular file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Built Notched Claude Code hook is missing at ${path}. Run pnpm build:hook, then re-run pnpm notched install.`);
    }
    throw error;
  }
}

/**
 * In a checkout with the hook's sources, the build must match them: an older build paired with newer settings would
 * reject events it does not know (for example PostToolUseFailure). A release folder has no sources; there the check
 * is skipped (the release build checked it). Same fingerprint as scripts/build-hook.mjs.
 */
async function requireCurrentBuild(repoRoot: string): Promise<void> {
  let manifest: { sourceHash?: unknown; trackedFiles?: unknown };
  try {
    manifest = JSON.parse(await readFile(join(repoRoot, "apps", "claude-code-hook", "dist", "hook-build.json"), "utf8")) as typeof manifest;
  } catch {
    return;
  }
  if (typeof manifest.sourceHash !== "string" || !Array.isArray(manifest.trackedFiles)) return;
  const hash = createHash("sha256");
  for (const file of manifest.trackedFiles) {
    if (typeof file !== "string") return;
    let content: Buffer;
    try {
      content = await readFile(join(repoRoot, file));
    } catch {
      return;
    }
    hash.update(file);
    hash.update("\0");
    hash.update(content);
    hash.update("\0");
  }
  if (`sha256:${hash.digest("hex")}` !== manifest.sourceHash) {
    throw new Error("The built Notched hook is older than its sources. Run pnpm build:hook, then install again.");
  }
}

export async function applyInstall(plan: InstallPlan): Promise<string[]> {
  const done: string[] = [];
  const latest = await readRegularFile(plan.settingsPath);
  if (latest !== plan.settingsBefore) throw new Error(`${plan.settingsPath} changed since it was read; nothing was written.`);
  // The hook goes in place before the settings point at it.
  if (plan.hookCopy) {
    await replaceHookCopy(plan.hookCopy.from, plan.hookCopy.to);
    done.push(`Copied the built hook to ${plan.hookCopy.to}.`);
  }
  if (plan.settingsAfter !== plan.settingsBefore) {
    await mkdir(dirname(plan.settingsPath), { recursive: true });
    if (plan.settingsBefore !== undefined) {
      const backup = `${plan.settingsPath}.before-notched-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      await copyFile(plan.settingsPath, backup);
      done.push(`Saved the previous settings as ${backup}.`);
    }
    const temporary = `${plan.settingsPath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, plan.settingsAfter, { encoding: "utf8", flag: "wx" });
      await rename(temporary, plan.settingsPath);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
    done.push(`Updated ${plan.settingsPath}.`);
  }
  for (const file of plan.machineFiles) {
    if (file.action !== "create") continue;
    await mkdir(dirname(file.path), { recursive: true });
    const text = file.text ?? (await readFile(file.from!, "utf8"));
    try {
      await writeFile(file.path, text, { encoding: "utf8", flag: "wx" });
      done.push(`Created ${file.path}.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      done.push(`Kept ${file.path} (it appeared while installing).`);
    }
  }
  return done;
}

async function readRegularFile(path: string): Promise<string | undefined> {
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error(`${path} is not a regular file; refusing to use it.`);
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Puts a fresh copy of the built hook (bundle, build manifest, built-in Profiles) at `to`. It is assembled next to
 * the target first, then swapped in, so a hook process starting meanwhile sees the old copy or the new one, never half.
 */
async function replaceHookCopy(from: string, to: string): Promise<void> {
  const staged = `${to}.new-${process.pid}-${randomUUID()}`;
  const previous = `${to}.old-${process.pid}-${randomUUID()}`;
  await mkdir(dirname(to), { recursive: true });
  try {
    await cp(from, staged, { recursive: true, errorOnExist: true, force: false });
    await rename(join(staged, "hook.mjs"), join(staged, INSTALLED_HOOK_FILE));
    let moved = false;
    try {
      await retryRename(to, previous);
      moved = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await retryRename(staged, to);
    if (moved) await rm(previous, { recursive: true, force: true }).catch(() => undefined);
  } finally {
    await rm(staged, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Windows refuses a rename briefly while another process has a file in the folder open. */
async function retryRename(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      await new Promise((done) => setTimeout(done, 50 * (attempt + 1)));
    }
  }
}

