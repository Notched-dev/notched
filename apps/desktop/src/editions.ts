// Edition choices for the Library: what this machine/project follows, and previews for changing it.
//
// All writes go through `@notched/profiles` (the machine default and per-project choices under `~/.notched`);
// a project's own `notched.profile.json` is never touched. Preview needs come from `@notched/picker` so a choice
// that cannot run here is visible before saving.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { editionNeeds } from "@notched/picker";
import { notchedHome, readSeenProjects } from "@notched/home";
import {
  readEditionChoice,
  validateProjectProfileSelection,
  type EditionChoice,
  type LibraryEntry,
  type ProjectProfileSelection,
} from "@notched/profiles";
import { listedLibrary } from "./library.js";
import { cannotRunLine, hookEditions } from "./hookEditions.js";

export interface EditionSummary {
  state: "none" | "invalid" | "ok";
  source: "project" | "machine-project" | "machine-default" | null;
  where: string | null;
  editionId: string | null;
  editionName: string | null;
  /** `<editionId>@<version>`: versions of one Profile share edition ids, so screens match choices by this. */
  key: string | null;
  /** False when the recorded choice names a package this installation no longer has. */
  found: boolean;
  errors: string[];
  /** The recorded choice itself, so a screen can put it back (Undo). Null unless the state is "ok". */
  selection: { profileId: string; version: string; intensityId: string } | null;
}

export interface SeenProjectView {
  path: string;
  name: string;
  lastRunAt: string;
  exists: boolean;
  choice: EditionSummary;
}

export function editionSummary(choice: EditionChoice, entries: readonly LibraryEntry[]): EditionSummary {
  if (choice.state === "none") return { state: "none", source: null, where: null, editionId: null, editionName: null, key: null, found: false, errors: [], selection: null };
  if (choice.state === "invalid") return { state: "invalid", source: choice.source, where: choice.where, editionId: null, editionName: null, key: null, found: false, errors: choice.errors, selection: null };
  const entry = entries.find((item) => item.profileId === choice.selection.profileId && item.version === choice.selection.version);
  const edition = entry?.intensities.find((intensity) => intensity.id === choice.selection.intensityId);
  const editionId = edition?.editionId ?? `${choice.selection.profileId}@${choice.selection.version}/${choice.selection.intensityId}`;
  return {
    state: "ok",
    source: choice.source,
    where: choice.where,
    editionId,
    key: `${editionId}@${choice.selection.version}`,
    editionName: edition?.editionName ?? `${choice.selection.profileId} ${choice.selection.version} · ${choice.selection.intensityId}`,
    found: edition !== undefined,
    errors: [],
    selection: { profileId: choice.selection.profileId, version: choice.selection.version, intensityId: choice.selection.intensityId },
  };
}

export async function readEditionSummary(projectRoot: string): Promise<EditionSummary> {
  const [choice, library] = await Promise.all([readEditionChoice(projectRoot), listedLibrary()]);
  return editionSummary(choice, library.all as LibraryEntry[]);
}

async function folderExists(path: string): Promise<boolean> {
  try {
    const entries = await readdir(path);
    return Array.isArray(entries);
  } catch {
    return false;
  }
}

export async function readSeenProjectViews(): Promise<SeenProjectView[]> {
  const seen = await readSeenProjects();
  return Promise.all(seen.map(async (item) => ({
    path: item.path,
    name: item.path.split(/[\\/]/).filter(Boolean).at(-1) ?? item.path,
    lastRunAt: item.lastRunAt,
    exists: await folderExists(item.path),
    choice: await readEditionSummary(item.path),
  })));
}

export function isSeenProject(path: string, projects: readonly SeenProjectView[]): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  return projects.some((project) => project.path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase() === normalized);
}

export type EditionScope = "every" | "project" | "clear";

export interface EditionPlan {
  scope: EditionScope;
  selection: ProjectProfileSelection | null;
  /** The project the preview was made for (this repo for "every", the chosen one for "project"/"clear"). */
  projectRoot: string;
  target: string;
  needs: string[];
}

function selectionLabel(entry: LibraryEntry, selection: ProjectProfileSelection): string {
  return entry.intensities.find((intensity) => intensity.id === selection.intensityId)?.editionName ?? `${entry.profileId} ${entry.version} · ${selection.intensityId}`;
}

/**
 * Validates a choice and computes the plain "what this still needs here" lines. Writing happens later, after the
 * user confirms the preview.
 */
export async function planEditionChange(input: {
  scope: EditionScope;
  projectRoot: string;
  selection?: ProjectProfileSelection;
}): Promise<EditionPlan> {
  const library = await listedLibrary();
  if (input.scope === "clear") {
    return { scope: "clear", selection: null, projectRoot: input.projectRoot, target: "reset this project to the machine's default Profile", needs: [] };
  }
  if (!input.selection) throw new Error("A Profile and intensity are required.");
  const all = library.all as LibraryEntry[];
  const errors = validateProjectProfileSelection(input.selection, all);
  if (errors.length > 0) throw new Error(errors.join(" "));
  const entry = all.find((item) => item.profileId === input.selection!.profileId && item.version === input.selection!.version)!;
  const v2 = (entry as { format?: string }).format === "notched.profile/2";
  // Whether it runs is the installed hook's answer for this folder, not a guess: an edition it cannot run is refused
  // here, so a choice never silently falls back.
  // A machine default applies to every project, so it is checked against this machine's settings, not one project's.
  const hook = await hookEditions(input.scope === "every" ? notchedHome() : input.projectRoot);
  const { profileId, version, intensityId } = input.selection;
  const check = hook.state === "ok" ? hook.editions.find((item) => item.profileId === profileId && item.version === version && item.editionId === intensityId) : undefined;
  if (check && !check.runs) throw new Error(cannotRunLine(hook, profileId, version, intensityId)!);
  const needs = v2 ? [] : await editionNeeds(entry, intensityId, input.projectRoot);
  if (hook.state !== "ok") needs.unshift(hook.message);
  else if (!check) needs.unshift(cannotRunLine(hook, profileId, version, intensityId)!);
  else needs.push(...(check.notes ?? []));
  return {
    scope: input.scope,
    selection: input.selection,
    projectRoot: input.projectRoot,
    target: input.scope === "every"
      ? `make ${selectionLabel(entry, input.selection)} the default for every project on this machine`
      : `use ${selectionLabel(entry, input.selection)} only in ${input.projectRoot}`,
    needs,
  };
}
