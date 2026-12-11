// Locating the Profile library for this installation.
//
// `@notched/profiles` resolves its built-in folder relative to its own source file. Once the server is bundled into
// `dist/server.mjs` that path no longer exists, so Desktop locates the same folder itself: next to `dist/` in the
// packaged app, or in the workspace during development.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listLibrary, type LibraryEntry, type LibraryListing, type ProjectProfileSelection } from "@notched/profiles";

const HERE = dirname(fileURLToPath(import.meta.url));

function builtInLibraryDir(): string | undefined {
  const candidates = [
    join(HERE, "..", "library"),
    join(HERE, "..", "..", "..", "packages", "profiles", "library"),
  ];
  return candidates.find((path) => existsSync(path));
}

export function listedLibrary(): Promise<LibraryListing> {
  const builtInDir = builtInLibraryDir();
  return builtInDir ? listLibrary({ builtInDir }) : listLibrary();
}

export interface EditionView {
  profileId: string;
  version: string;
  intensityId: string;
  editionId: string;
  editionName: string;
  /** The edition exists in the library; false when the recorded choice names a package this install no longer has. */
  found: boolean;
}

/**
 * The edition a project choice names, looked up in the library. A recorded choice can outlive a package (for example
 * after a reinstall), so an unknown selection keeps its raw ids instead of pretending to be a known edition.
 */
export function editionForSelection(selection: ProjectProfileSelection, entries: readonly LibraryEntry[]): EditionView {
  const entry = entries.find((item) => item.profileId === selection.profileId && item.version === selection.version);
  const edition = entry?.intensities.find((intensity) => intensity.id === selection.intensityId);
  if (!entry || !edition) {
    return {
      profileId: selection.profileId,
      version: selection.version,
      intensityId: selection.intensityId,
      editionId: `${selection.profileId}@${selection.version}/${selection.intensityId}`,
      editionName: `${selection.profileId} ${selection.version} · ${selection.intensityId}`,
      found: false,
    };
  }
  return {
    profileId: entry.profileId,
    version: entry.version,
    intensityId: edition.id,
    editionId: edition.editionId,
    editionName: edition.editionName,
    found: true,
  };
}
