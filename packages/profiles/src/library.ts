import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notchedHome } from "@notched/home";
import { validateProfilePackage, type ExecutionMode, type ProfilePackage } from "./profile.js";
import { isProfilePackageV2, validateProfilePackageV2, type ProfilePackageV2 } from "./profileV2.js";
import { compileEdition } from "./flow.js";

/**
 * The Profile library: every Profile package Notched can offer in this installation, and the project's choice.
 *
 * Sources today: **built-in** packages shipped with `@notched/profiles` (in `library/`), and **installed** packages in
 * the user's library folder (default `~/.notched/library`, one package per `.json` file). Later sources (Official
 * Profiles, a store) add entries the same way; the source and publisher stay visible on every entry.
 *
 * Every entry is a validated, hashed package. Invalid files are reported separately and never offered.
 */
export interface LibraryStep {
  id: string;
  role: string;
  mandatory: boolean;
  summary?: string;
  settings?: Record<string, string | number | boolean>;
}

export interface LibraryEntry {
  profileId: string;
  version: string;
  displayName: string;
  description?: string;
  publisherId?: string;
  source: "built-in" | "installed";
  packageHash: string;
  /** The kind of project it is made for. Default `general`. */
  sector: string;
  /** Where it may run. Default local only. */
  executionModes: ExecutionMode[];
  /** One line for the library card, when the package has one. */
  summary?: string;
  /** What kinds of work it is made for (stable ids). Empty when the package does not say. */
  useCases: string[];
  /** Search words (stable ids). */
  tags: string[];
  /**
   * A built-in version kept only so projects that chose it, and receipts that name it, still resolve (published
   * versions are immutable). Libraries hide it unless it is in use. Retired packages live in `library/retired/`.
   */
  retired?: true;
  defaultIntensityId: string;
  /**
   * Each intensity is a fixed, named edition of the Profile, not a setting: its own steps, chosen as a whole.
   * `editionId` is `publisher/profile-sector-intensity`, `editionName` the display name.
   */
  intensities: Array<{ id: string; label: string; editionId: string; editionName: string; steps: LibraryStep[] }>;
  /** Absent on v1 entries (older callers build entries without it). */
  format?: "notched.profile/1";
  package: ProfilePackage;
}

/**
 * A `notched.profile/2` package in the library. Same card fields as a v1 entry; its editions come from the package's
 * editions, with `steps` summarizing the blocks each one runs (`role` is the block type). Runtimes run it through
 * `compileEdition`, never through `package.intensityVariants` (it has none).
 */
export interface LibraryEntryV2 extends Omit<LibraryEntry, "package" | "format"> {
  format: "notched.profile/2";
  package: ProfilePackageV2;
}

export interface LibraryListing {
  /** v1 packages, the ones today's runtime (the hook, the gate, receipts) can run. Unchanged for existing callers. */
  entries: LibraryEntry[];
  /** v2 packages (flows of blocks). The hook cannot run them yet; Desktop and the bench can list and compare them. */
  v2Entries: LibraryEntryV2[];
  /** Both, side by side, in library order. */
  all: Array<LibraryEntry | LibraryEntryV2>;
  invalid: Array<{ path: string; errors: string[] }>;
}

export interface LibraryOptions {
  /** The user's installed-Profile folder. Default: `library` in Notched's per-machine folder (`~/.notched`, or `NOTCHED_HOME`). */
  libraryDir?: string;
  /** Overrides the built-in folder, for tests. */
  builtInDir?: string;
}

/**
 * Built-in packages: `packages/profiles/library` when running from source. The built hook (one bundled file, run
 * from wherever it was installed) carries a copy in a `library-builtin` folder next to itself. Other bundles keep the
 * earlier rule, a `library` folder one level up (Desktop's packaged app relies on it).
 */
export const BUILT_IN_LIBRARY_DIR = builtInLibraryDir();

function builtInLibraryDir(): string {
  const here = fileURLToPath(import.meta.url);
  if (here.replaceAll("\\", "/").includes("/packages/profiles/")) return fileURLToPath(new URL("../library/", import.meta.url));
  const nextToBundle = join(dirname(here), "library-builtin");
  return existsSync(nextToBundle) ? nextToBundle : fileURLToPath(new URL("../library/", import.meta.url));
}
export const DEFAULT_LIBRARY_DIR = join(homedir(), ".notched", "library");
const MAX_PACKAGE_BYTES = 512 * 1024;

export async function listLibrary(options: LibraryOptions = {}): Promise<LibraryListing> {
  const listing: LibraryListing = { entries: [], v2Entries: [], all: [], invalid: [] };
  await collect(options.builtInDir ?? BUILT_IN_LIBRARY_DIR, "built-in", listing);
  await collect(join(options.builtInDir ?? BUILT_IN_LIBRARY_DIR, "retired"), "built-in", listing, true);
  // Installed Profiles live in Notched's per-machine folder (NOTCHED_HOME moves it, like every other machine file).
  await collect(options.libraryDir ?? join(notchedHome(), "library"), "installed", listing);
  // One entry per exact Profile version across both formats; a built-in wins over an installed copy with the same ID and version.
  const seen = new Map<string, LibraryEntry | LibraryEntryV2>();
  for (const entry of [...listing.entries, ...listing.v2Entries]) {
    const key = `${entry.profileId}@${entry.version}`;
    const existing = seen.get(key);
    if (!existing) seen.set(key, entry);
    else if (existing.packageHash !== entry.packageHash) {
      listing.invalid.push({ path: `${entry.source}:${key}`, errors: [`${key} is already provided by the ${existing.source} library with different contents; published versions are immutable.`] });
    }
  }
  listing.all = [...seen.values()].sort((a, b) => (a.source === b.source ? a.displayName.localeCompare(b.displayName) : a.source === "built-in" ? -1 : 1));
  listing.entries = listing.all.filter((entry): entry is LibraryEntry => entry.format !== "notched.profile/2");
  listing.v2Entries = listing.all.filter((entry): entry is LibraryEntryV2 => entry.format === "notched.profile/2");
  return listing;
}

async function collect(dir: string, source: LibraryEntry["source"], listing: LibraryListing, retired = false): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    listing.invalid.push({ path: dir, errors: [`The ${source} library folder could not be read.`] });
    return;
  }
  for (const name of names) {
    const path = join(dir, name);
    let value: unknown;
    try {
      const bytes = await readFile(path);
      if (bytes.length > MAX_PACKAGE_BYTES) throw new Error(`larger than ${MAX_PACKAGE_BYTES} bytes`);
      value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
    } catch (error) {
      listing.invalid.push({ path, errors: [`Not a readable Profile package: ${error instanceof Error ? error.message : String(error)}.`] });
      continue;
    }
    if (isProfilePackageV2(value)) {
      const validationV2 = validateProfilePackageV2(value);
      if (!validationV2.valid || !validationV2.packageHash) {
        listing.invalid.push({ path, errors: validationV2.errors });
        continue;
      }
      listing.v2Entries.push({ ...toEntryV2(value, source, validationV2.packageHash), ...(retired ? { retired: true as const } : {}) });
      continue;
    }
    const validation = validateProfilePackage(value as ProfilePackage);
    if (!validation.valid || !validation.packageHash) {
      listing.invalid.push({ path, errors: validation.errors });
      continue;
    }
    listing.entries.push({ ...toEntry(value as ProfilePackage, source, validation.packageHash), ...(retired ? { retired: true as const } : {}) });
  }
}

/** Publisher used in edition IDs when a package names none. */
export const UNPUBLISHED = "unpublished";

/**
 * An edition's ID: `publisher/profile-sector-intensity`, for example `notched/bugfix-proof-first-general-standard`. It names what
 * the edition does. Where it runs (local, Official BYOK, hosted) is not part of it: that is declared on the Profile
 * and recorded per call on receipts, so one method keeps one name and one hash however it runs.
 */
export function editionId(profile: ProfilePackage | ProfilePackageV2, intensityId: string): string {
  const sector = profile.metadata?.sector ?? "general";
  // A Profile named after its sector (General, in the general sector) says it once: `notched/general-standard`.
  return `${profile.metadata?.publisherId ?? UNPUBLISHED}/${profile.id === sector ? profile.id : `${profile.id}-${sector}`}-${intensityId}`;
}

/**
 * What people see for a level (decided 2026-12-19): Notched's three levels are Notch 1, 2 and 3, because a higher
 * notch puts more into the run (stronger models, more planning and watching, a harder gate), not only a stricter gate.
 * The ids (light, standard, strict) and each package's own label stay as they are: published versions are immutable
 * and receipts record the id. A level with another id keeps its package label.
 */
const NOTCH_NAMES: Readonly<Record<string, string>> = { light: "Notch 1", standard: "Notch 2", strict: "Notch 3" };

export function levelName(intensityId: string, packageLabel?: string): string {
  return NOTCH_NAMES[intensityId] ?? packageLabel ?? intensityId;
}

/** Display name of an edition, for example "Bugfix: Proof First · General · Notch 2", or "General · Notch 2". */
export function editionName(profile: ProfilePackage | ProfilePackageV2, intensityId: string): string {
  const intensity = profile.schemaVersion === "notched.profile/2" ? profile.editions.find((item) => item.id === intensityId) : profile.intensityVariants.find((item) => item.id === intensityId);
  const sector = profile.metadata?.sector ?? "general";
  const sectorName = sector.charAt(0).toUpperCase() + sector.slice(1).replaceAll("-", " ");
  return [profile.displayName, ...(sectorName === profile.displayName ? [] : [sectorName]), levelName(intensityId, intensity?.label)].join(" · ");
}

function toEntry(profile: ProfilePackage, source: LibraryEntry["source"], packageHash: string): LibraryEntry {
  return {
    profileId: profile.id,
    version: profile.version,
    displayName: profile.displayName,
    ...(profile.metadata?.description ? { description: profile.metadata.description } : {}),
    ...(profile.metadata?.publisherId ? { publisherId: profile.metadata.publisherId } : {}),
    source,
    packageHash,
    sector: profile.metadata?.sector ?? "general",
    executionModes: [...(profile.metadata?.executionModes ?? ["local"])],
    ...(profile.metadata?.summary ? { summary: profile.metadata.summary } : {}),
    useCases: [...(profile.metadata?.useCases ?? [])],
    tags: [...(profile.metadata?.tags ?? [])],
    defaultIntensityId: profile.defaultIntensityId,
    intensities: profile.intensityVariants.map((intensity) => ({
      id: intensity.id,
      label: levelName(intensity.id, intensity.label),
      editionId: editionId(profile, intensity.id),
      editionName: editionName(profile, intensity.id),
      steps: intensity.steps.map((step) => ({ id: step.id, role: step.role, mandatory: step.mandatory, ...(step.summary ? { summary: step.summary } : {}), ...(step.settings ? { settings: { ...step.settings } } : {}) })),
    })),
    package: profile,
  };
}

function toEntryV2(profile: ProfilePackageV2, source: LibraryEntry["source"], packageHash: string): LibraryEntryV2 {
  return {
    format: "notched.profile/2",
    profileId: profile.id,
    version: profile.version,
    displayName: profile.displayName,
    ...(profile.metadata?.description ? { description: profile.metadata.description } : {}),
    ...(profile.metadata?.publisherId ? { publisherId: profile.metadata.publisherId } : {}),
    source,
    packageHash,
    sector: profile.metadata?.sector ?? "general",
    executionModes: [...(profile.metadata?.executionModes ?? ["local"])],
    ...(profile.metadata?.summary ? { summary: profile.metadata.summary } : {}),
    useCases: [...(profile.metadata?.useCases ?? [])],
    tags: [...(profile.metadata?.tags ?? [])],
    defaultIntensityId: profile.defaultEditionId,
    intensities: profile.editions.map((edition) => ({
      id: edition.id,
      label: levelName(edition.id, edition.label),
      editionId: editionId(profile, edition.id),
      editionName: editionName(profile, edition.id),
      // What the edition runs, in order, as plain steps for the library and Desktop.
      steps: compileEdition(profile, edition.id).nodes.map((node) => ({
        id: node.blockId,
        role: node.type,
        mandatory: node.mandatory,
        ...(node.summary ? { summary: node.summary } : {}),
        ...(Object.keys(node.settings).length ? { settings: flatSettings(node.settings) } : {}),
      })),
    })),
    package: profile,
  };
}

/** LibraryStep settings are flat scalars; lists and objects are shown as text. */
function flatSettings(settings: Record<string, unknown>): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(settings)) {
    out[key] = typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? value : JSON.stringify(value);
  }
  return out;
}

/** The project's Profile choice, a small file meant to be committed with the project. */
export const PROJECT_PROFILE_FILE = "notched.profile.json";
export const PROJECT_PROFILE_SCHEMA = "notched.project-profile/1";

export interface ProjectProfileSelection {
  profileId: string;
  version: string;
  intensityId: string;
}

export type ProjectProfileRead = { state: "none" } | { state: "invalid"; errors: string[] } | { state: "ok"; selection: ProjectProfileSelection };

export async function readProjectProfile(projectRoot: string): Promise<ProjectProfileRead> {
  let text: string;
  try {
    text = await readFile(resolve(projectRoot, PROJECT_PROFILE_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "none" };
    return { state: "invalid", errors: [`${PROJECT_PROFILE_FILE} could not be read.`] };
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: [`${PROJECT_PROFILE_FILE} is not valid JSON.`] };
  }
  const errors: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { state: "invalid", errors: [`${PROJECT_PROFILE_FILE} must be a JSON object.`] };
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!["schemaVersion", "profileId", "version", "intensityId"].includes(key)) errors.push(`Unknown field '${key}'.`);
  if (record.schemaVersion !== PROJECT_PROFILE_SCHEMA) errors.push(`schemaVersion must be '${PROJECT_PROFILE_SCHEMA}'.`);
  for (const key of ["profileId", "version", "intensityId"]) if (typeof record[key] !== "string" || !(record[key] as string).trim()) errors.push(`${key} must be a non-empty string.`);
  if (errors.length > 0) return { state: "invalid", errors };
  return { state: "ok", selection: { profileId: record.profileId as string, version: record.version as string, intensityId: record.intensityId as string } };
}

/** The file contents for a selection, in the one canonical layout Desktop and the CLI both write. */
export function projectProfileFileText(selection: ProjectProfileSelection): string {
  return `${JSON.stringify({ schemaVersion: PROJECT_PROFILE_SCHEMA, profileId: selection.profileId, version: selection.version, intensityId: selection.intensityId }, null, 2)}\n`;
}

/** Problems with a selection against the library; empty when the exact Profile version and intensity exist. */
export function validateProjectProfileSelection(selection: ProjectProfileSelection, entries: readonly LibraryEntry[]): string[] {
  const entry = entries.find((item) => item.profileId === selection.profileId && item.version === selection.version);
  if (!entry) return [`Profile ${selection.profileId}@${selection.version} is not in the library.`];
  if (!entry.intensities.some((intensity) => intensity.id === selection.intensityId)) return [`Profile ${selection.profileId}@${selection.version} has no intensity '${selection.intensityId}'.`];
  return [];
}
