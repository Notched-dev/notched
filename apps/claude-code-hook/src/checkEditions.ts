// `--check-editions`: the hook says which library editions it would run, without handling a hook event. Desktop asks
// the installed hook (the copy every project runs), not its own code, so what Desktop shows is what runs.
import { claudeCodeEditionSupport } from "@notched/adapter-claude-code";
import { listLibrary, type LibraryOptions } from "@notched/profiles";

export const EDITION_CHECK_SCHEMA = "notched.hook-edition-check/1";

export interface EditionCheck {
  profileId: string;
  version: string;
  editionId: string;
  runs: boolean;
  /** Why it cannot run here, when it cannot. */
  reason?: string;
  /** What runs but is not applied in full yet, when it runs. */
  notes?: string[];
}

export interface EditionCheckReport {
  schema: typeof EDITION_CHECK_SCHEMA;
  projectRoot: string;
  editions: EditionCheck[];
}

/** Every edition in the library this hook reads, checked the way a prompt in `projectRoot` would be. */
export async function checkEditions(projectRoot: string, library: LibraryOptions = {}): Promise<EditionCheckReport> {
  const listing = await listLibrary(library);
  const editions: EditionCheck[] = [];
  for (const entry of listing.all) {
    for (const intensity of entry.intensities) {
      const support = claudeCodeEditionSupport(entry, intensity.id, projectRoot);
      editions.push({
        profileId: entry.profileId,
        version: entry.version,
        editionId: intensity.id,
        runs: support.runs,
        ...(support.runs ? { notes: support.notes } : { reason: support.reason }),
      });
    }
  }
  return { schema: EDITION_CHECK_SCHEMA, projectRoot, editions };
}

/**
 * Reads `{ "projectRoot": "...", "libraryDir"?: "..." }` from stdin and prints the report as JSON. `libraryDir` replaces
 * the installed-Profile folder, so a Profile can be checked before it is installed.
 */
export async function runCheckEditions(stdin: string): Promise<void> {
  let projectRoot = process.cwd();
  const library: LibraryOptions = {};
  try {
    const value = JSON.parse(stdin || "{}") as { projectRoot?: unknown; libraryDir?: unknown };
    if (typeof value.projectRoot === "string" && value.projectRoot) projectRoot = value.projectRoot;
    if (typeof value.libraryDir === "string" && value.libraryDir) library.libraryDir = value.libraryDir;
  } catch {
    // No usable input: check against the current folder.
  }
  process.stdout.write(`${JSON.stringify(await checkEditions(projectRoot, library))}\n`);
}
