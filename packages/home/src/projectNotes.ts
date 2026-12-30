// What Notched has learned about one project, kept on this machine only.
//
// Notes live in `<home>/projects/<project id>/notes.json`, outside the repository: the agent cannot edit them (they
// are not in its project), a commit never carries them, and every worktree or fresh clone of the same project shares
// them. They never go to Notched Hosted to be stored, and never into receipts; a model sees them only as part of one
// call's input, like the project facts. Decided 2026-12-18: always local, also with Hosted.
//
// Each note is one short fact with where it came from. Learned notes fade when no run has confirmed them for
// FADE_AFTER_DAYS; a note a person wrote (`pinned`) never fades. See docs/context-engineering.md.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { notchedHome, projectKey } from "./index.js";

const run = promisify(execFile);

export const PROJECT_NOTES_SCHEMA = "notched.project-notes/1";
export const NOTE_KINDS = ["check", "drift", "hotspot", "layout", "correction"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const MAX_NOTE_CHARS = 200;
export const FADE_AFTER_DAYS = 30;
const MAX_NOTES = 80;
const MAX_PER_KIND: Record<NoteKind, number> = { check: 12, drift: 6, hotspot: 10, layout: 8, correction: 20 };

export interface ProjectNote {
  /** Stable within the project: `<kind>:<key>`, so a later run updates the same note instead of adding another. */
  id: string;
  kind: NoteKind;
  text: string;
  /** A run id, or "you" for a note a person wrote. */
  source: string;
  firstSeen: string;
  lastSeen: string;
  /** How many runs confirmed it. */
  count: number;
  pinned?: true;
  /** Found by Notched but not yet kept by the user: shown in Desktop to keep or dismiss, never to a model. */
  suggested?: true;
  /** Small numbers a learner keeps for itself (for example a check's passes and failures). */
  data?: Record<string, number>;
}

export interface ProjectNotesFile {
  schema: typeof PROJECT_NOTES_SCHEMA;
  /** How the project was recognised (never a URL with credentials in it). */
  project: { by: "remote" | "git-common-dir" | "folder"; key: string; lastPath: string };
  notes: ProjectNote[];
  /** Ids of suggestions the user dismissed, so the same one is not suggested again. */
  dismissed?: string[];
}

export interface NoteUpdate {
  kind: NoteKind;
  key: string;
  text: string;
  source: string;
  data?: Record<string, number>;
  /** A suggestion for the user to keep (see ProjectNote.suggested). */
  suggested?: boolean;
}

/** A git remote without credentials, protocol or `.git`, lowercased host: `github.com/owner/repo`. */
export function normalizeRemote(url: string): string | undefined {
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  const scp = /^[^@/\s]+@([^:/\s]+):(.+)$/.exec(trimmed);
  let host: string;
  let path: string;
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "file:") return undefined;
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return undefined;
    }
  }
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return path ? `${host.toLowerCase()}/${path}` : undefined;
}

/**
 * Which project a folder belongs to, the same for every worktree and clone of it: its `origin` remote when it has one,
 * else its git common directory (worktrees of one clone share it), else the folder itself.
 */
export async function identifyProject(projectRoot: string): Promise<ProjectNotesFile["project"] & { id: string }> {
  // One stop asks several times. The answer is kept while the repository's config file is unchanged.
  const stamp = await configStamp(resolve(projectRoot));
  if (stamp === undefined) return askGitWhichProject(projectRoot);
  const known = identities.get(stamp);
  if (known) return { ...known };
  const found = await askGitWhichProject(projectRoot);
  identities.set(stamp, found);
  return { ...found };
}

const identities = new Map<string, ProjectNotesFile["project"] & { id: string }>();

/** The folder's own repository config and when it last changed; undefined (ask git) when the folder is not a repository's top. */
async function configStamp(root: string): Promise<string | undefined> {
  try {
    let gitDir = join(root, ".git");
    if ((await stat(gitDir)).isFile()) {
      // A worktree: its .git file points to a folder whose "commondir" points to the shared one.
      gitDir = resolve(root, (await readFile(gitDir, "utf8")).replace(/^gitdir:\s*/, "").trim());
      gitDir = resolve(gitDir, (await readFile(join(gitDir, "commondir"), "utf8")).trim());
    }
    const config = await stat(join(gitDir, "config"));
    return `${root}\0${config.mtimeMs}\0${config.size}`;
  } catch {
    return undefined;
  }
}

async function askGitWhichProject(projectRoot: string): Promise<ProjectNotesFile["project"] & { id: string }> {
  const git = async (args: string[]) => (await run("git", args, { cwd: projectRoot, timeout: 3_000, windowsHide: true })).stdout.trim();
  const lastPath = resolve(projectRoot);
  const id = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);
  const remote = normalizeRemote(await git(["remote", "get-url", "origin"]).catch(() => ""));
  if (remote) return { by: "remote", key: remote, lastPath, id: id(`remote:${remote}`) };
  const common = await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).catch(() => "");
  if (common) {
    const key = projectKey(common);
    return { by: "git-common-dir", key, lastPath, id: id(`git:${key}`) };
  }
  const key = projectKey(projectRoot);
  return { by: "folder", key, lastPath, id: id(`folder:${key}`) };
}

export function projectNotesPath(projectId: string, environment: NodeJS.ProcessEnv = process.env): string {
  if (!/^[0-9a-f]{16}$/.test(projectId)) throw new Error("not a project id");
  return join(notchedHome(environment), "projects", projectId, "notes.json");
}

/** The project's notes, faded ones left out. Empty when there are none or the file cannot be read. */
export async function readProjectNotes(projectRoot: string, options: { environment?: NodeJS.ProcessEnv; now?: Date } = {}): Promise<ProjectNote[]> {
  const project = await identifyProject(projectRoot);
  const file = await readNotesFile(projectNotesPath(project.id, options.environment));
  return file ? fresh(file.notes, options.now ?? new Date()) : [];
}

/** Adds or confirms notes (one write, atomic). Returns the notes as stored. */
export async function recordProjectNotes(projectRoot: string, updates: readonly NoteUpdate[], options: { environment?: NodeJS.ProcessEnv; now?: Date } = {}): Promise<ProjectNote[]> {
  const now = options.now ?? new Date();
  const project = await identifyProject(projectRoot);
  const path = projectNotesPath(project.id, options.environment);
  const stored = await readNotesFile(path);
  const existing = stored?.notes ?? [];
  const dismissed = new Set(stored?.dismissed ?? []);
  const byId = new Map(fresh(existing, now).map((note) => [note.id, note]));
  for (const update of updates) {
    if (!NOTE_KINDS.includes(update.kind) || !/^[\w.:/@-]{1,80}$/.test(update.key)) continue;
    const id = `${update.kind}:${update.key}`;
    const text = oneLine(update.text);
    if (!text) continue;
    const before = byId.get(id);
    if (update.suggested && dismissed.has(id)) continue;
    // A note the user kept keeps the user's wording.
    if (before?.pinned) { byId.set(id, { ...before, lastSeen: now.toISOString(), count: before.count + 1 }); continue; }
    byId.set(id, {
      id, kind: update.kind, text, source: update.source,
      firstSeen: before?.firstSeen ?? now.toISOString(), lastSeen: now.toISOString(), count: (before?.count ?? 0) + 1,
      ...(update.suggested ? { suggested: true as const } : {}),
      ...(update.data ? { data: update.data } : {}),
    });
  }
  const notes = trim([...byId.values()]);
  const file: ProjectNotesFile = { schema: PROJECT_NOTES_SCHEMA, project: { by: project.by, key: project.key, lastPath: project.lastPath }, notes, ...(dismissed.size ? { dismissed: [...dismissed].slice(-200) } : {}) };
  await mkdir(join(path, ".."), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return notes;
}

/** Notes as text for a model, newest and most confirmed first within each kind, within `maxChars`. */
export function describeProjectNotes(notes: readonly ProjectNote[], options: { maxChars?: number; kinds?: readonly NoteKind[] } = {}): string | undefined {
  const maxChars = options.maxChars ?? 1_200;
  const kinds = options.kinds ?? NOTE_KINDS;
  const label: Record<NoteKind, string> = { correction: "the user said", check: "checks", drift: "past drift", hotspot: "often broken", layout: "layout" };
  const order = (note: ProjectNote) => kinds.indexOf(note.kind);
  // A hotspot is a pattern only once two runs saw it.
  const picked = notes.filter((note) => kinds.includes(note.kind) && noteShownToModels(note)).sort((a, b) => order(a) - order(b) || Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.lastSeen.localeCompare(a.lastSeen) || b.count - a.count);
  const lines: string[] = [];
  let used = 0;
  for (const note of picked) {
    const line = `- ${label[note.kind]}: ${note.text}${note.count > 1 && note.kind !== "hotspot" ? ` (seen in ${note.count} runs)` : ""}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.length ? lines.join("\n") : undefined;
}

async function readNotesFile(path: string): Promise<ProjectNotesFile | undefined> {
  try {
    const value = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, "")) as ProjectNotesFile;
    if (value?.schema !== PROJECT_NOTES_SCHEMA || !Array.isArray(value.notes)) return undefined;
    return { ...value, notes: value.notes.filter((note) => note && typeof note.id === "string" && NOTE_KINDS.includes(note.kind) && typeof note.text === "string" && typeof note.lastSeen === "string") };
  } catch {
    return undefined;
  }
}

function fresh(notes: readonly ProjectNote[], now: Date): ProjectNote[] {
  const cutoff = now.getTime() - FADE_AFTER_DAYS * 86_400_000;
  return notes.filter((note) => note.pinned || Date.parse(note.lastSeen) >= cutoff);
}

function trim(notes: ProjectNote[]): ProjectNote[] {
  const kept: ProjectNote[] = [];
  for (const kind of NOTE_KINDS) {
    const ofKind = notes.filter((note) => note.kind === kind).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.lastSeen.localeCompare(a.lastSeen));
    kept.push(...ofKind.slice(0, MAX_PER_KIND[kind]));
  }
  return kept.slice(0, MAX_NOTES);
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_NOTE_CHARS ? `${flat.slice(0, MAX_NOTE_CHARS - 1)}…` : flat;
}

/** Removes one note (the user's choice in Desktop). True when it was there. Atomic, like recordProjectNotes. */
export async function forgetProjectNote(projectRoot: string, id: string, options: { environment?: NodeJS.ProcessEnv } = {}): Promise<boolean> {
  return changeNote(projectRoot, id, "forget", options);
}

/** The user keeps a suggestion: it becomes their own note, reaches models, and never fades. */
export async function keepProjectNote(projectRoot: string, id: string, options: { environment?: NodeJS.ProcessEnv } = {}): Promise<boolean> {
  return changeNote(projectRoot, id, "keep", options);
}

async function changeNote(projectRoot: string, id: string, action: "forget" | "keep", options: { environment?: NodeJS.ProcessEnv }): Promise<boolean> {
  const project = await identifyProject(projectRoot);
  const path = projectNotesPath(project.id, options.environment);
  const file = await readNotesFile(path);
  if (!file || !file.notes.some((note) => note.id === id)) return false;
  const target = file.notes.find((note) => note.id === id)!;
  const next: ProjectNotesFile = action === "keep"
    ? { ...file, notes: file.notes.map((note) => (note.id === id ? (({ suggested: _s, ...rest }) => ({ ...rest, pinned: true as const, source: "you" }))(note) : note)) }
    // Forgetting a suggestion also stops it being suggested again.
    : { ...file, notes: file.notes.filter((note) => note.id !== id), ...(target.suggested ? { dismissed: [...(file.dismissed ?? []), id].slice(-200) } : {}) };
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return true;
}

/** Whether a note reaches models today (a hotspot needs two runs). */
export function noteShownToModels(note: ProjectNote): boolean {
  return !note.suggested && (note.kind !== "hotspot" || note.count >= 2);
}
