// The Profile library and the project's own Profile file, read-only.
//
// Reads the library through `@notched/profiles` (`listLibrary`, `readProjectProfile`). Desktop no longer writes a
// project's notched.profile.json: edition choices are saved on this machine (~/.notched) through /api/edition/*, and a
// project's own file, when it exists, is shown as deciding there.
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  PROJECT_PROFILE_FILE,
  readProjectProfile,
  validateProjectProfileSelection,
  type LibraryEntry,
  type ProjectProfileRead,
  type ProjectProfileSelection,
} from "@notched/profiles";
import { listedLibrary } from "./library.js";
import { withFlows, type AnyLibraryEntry, type LibraryEntryView } from "./flowView.js";

export class ProjectProfileError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface ProjectProfileView {
  state: ProjectProfileRead["state"];
  selection: ProjectProfileSelection | null;
  errors: string[];
  /** Problems with the recorded selection against the current library (for example a removed version). */
  problem: string[];
  file: string;
}

export type { LibraryEntryView };

export interface LibraryPageView {
  /** Every usable Profile, v1 and v2 side by side. */
  entries: LibraryEntryView[];
  invalid: Array<{ path: string; errors: string[] }>;
  project: ProjectProfileView;
  projectRoot: string;
}

export interface ProfilePageView {
  entry: LibraryEntryView;
  project: ProjectProfileView;
}

async function projectFile(projectRoot: string): Promise<string> {
  const rootReal = await realpath(projectRoot);
  return join(rootReal, PROJECT_PROFILE_FILE);
}

function projectView(project: ProjectProfileRead, entries: readonly AnyLibraryEntry[], file: string): ProjectProfileView {
  const selection = project.state === "ok" ? project.selection : null;
  return {
    state: project.state,
    selection,
    errors: project.state === "invalid" ? project.errors : [],
    problem: selection ? validateProjectProfileSelection(selection, entries as LibraryEntry[]) : [],
    file,
  };
}

/** Every usable Profile plus the project's current choice, invalid packages kept separate. */
export async function readLibraryPage(projectRoot: string): Promise<LibraryPageView> {
  const [listing, project, file] = await Promise.all([listedLibrary(), readProjectProfile(projectRoot), projectFile(projectRoot)]);
  return { entries: listing.all.map((entry) => withFlows(entry)), invalid: listing.invalid, project: projectView(project, listing.all, file), projectRoot };
}

/** One exact Profile version for its page. */
export async function readProfilePage(projectRoot: string, profileId: string, version: string): Promise<ProfilePageView> {
  const listing = await listedLibrary();
  const entry = listing.all.find((item) => item.profileId === profileId && item.version === version);
  if (!entry) throw new ProjectProfileError(404, `Profile ${profileId}@${version} is not in the library.`);
  const [project, file] = await Promise.all([readProjectProfile(projectRoot), projectFile(projectRoot)]);
  return { entry: withFlows(entry), project: projectView(project, listing.all, file) };
}
