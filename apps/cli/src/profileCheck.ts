// `notched profile check <file|folder>`: for Profile authors (people, or a model generating candidates). Each package is
// validated (format v1 or v2) and each edition gets the Claude Code hook's own "can this run?" answer, so a Profile
// that would only fall back is caught before anyone installs it. A Profile problem (the edition asks for something the
// hook cannot do) is kept apart from a setup gap on this machine (no Council or Supervisor settings): a valid edition
// that only needs settings this machine lacks is "needs-setup", not "cannot-run", and does not fail the check.
import { copyFile, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { claudeCodeEditionReadiness } from "@notched/adapter-claude-code";
import { listLibrary } from "@notched/profiles";

/** runs: runs here as things are. needs-setup: runs once the settings in `needsSettings` exist. cannot-run: a Profile problem. */
export type ProfileCheckEditionState = "runs" | "needs-setup" | "cannot-run";

export interface ProfileCheckEdition {
  editionId: string;
  /** The edition's short id within its Profile (`standard`), as an edition choice stores it. */
  intensityId: string;
  /** The hook can run this edition: true for "runs" and "needs-setup", false for "cannot-run". */
  runs: boolean;
  state: ProfileCheckEditionState;
  /** cannot-run: why the hook cannot run it anywhere. */
  reason?: string;
  /** needs-setup: the settings files this machine (or `--project`) lacks, such as notched.council.json. */
  needsSettings?: string[];
  /** needs-setup: what the hook says when it meets this edition here without them. */
  setupNote?: string;
  /** What runs but is not applied in full yet (for needs-setup: once the settings exist). */
  notes?: string[];
}

export interface ProfileCheckResult {
  packages: Array<{ profileId: string; version: string; format: string; editions: ProfileCheckEdition[] }>;
  invalid: Array<{ file: string; errors: string[] }>;
  /** True when something was checked, every package is valid, and the hook can run every edition (needs-setup included). */
  ok: boolean;
  /** True when ok and every edition runs here as things are, with no settings missing. */
  ready: boolean;
  /** Every settings file some edition needs and this machine (or `--project`) lacks; empty when none. */
  needsSettings: string[];
}

/**
 * Checks one package file or every `.json` in a folder. `projectRoot` decides where Council and Supervisor settings are
 * looked for (the project, then Notched's per-machine folder), as for a prompt in that project.
 */
export async function checkProfiles(target: string, projectRoot: string): Promise<ProfileCheckResult> {
  const isFolder = (await stat(target)).isDirectory();
  // An empty built-in folder: a checked package must never be hidden behind a built-in with the same id and version.
  const scratch = await mkdtemp(join(tmpdir(), "notched-profile-check-"));
  try {
    const builtInDir = join(scratch, "builtin");
    const single = join(scratch, "package");
    await mkdir(builtInDir);
    if (!isFolder) {
      await mkdir(single);
      // The library reads only .json files; a single file is checked whatever its name.
      await copyFile(target, join(single, `${basename(target).replace(/\.json$/i, "")}.json`));
    }
    const listing = await listLibrary({ libraryDir: isFolder ? target : single, builtInDir });
    const packages = listing.all
      .map((entry) => ({
        profileId: entry.profileId,
        version: entry.version,
        format: entry.format ?? "notched.profile/1",
        editions: entry.intensities.map((intensity): ProfileCheckEdition => {
          const readiness = claudeCodeEditionReadiness(entry, intensity.id, projectRoot);
          switch (readiness.state) {
            case "runs":
              return { editionId: intensity.editionId, intensityId: intensity.id, runs: true, state: "runs", notes: readiness.notes };
            case "needs-setup":
              return { editionId: intensity.editionId, intensityId: intensity.id, runs: true, state: "needs-setup", needsSettings: readiness.missingSettings, setupNote: readiness.reason, notes: readiness.notes };
            default:
              return { editionId: intensity.editionId, intensityId: intensity.id, runs: false, state: "cannot-run", reason: readiness.reason };
          }
        }),
      }));
    const invalid = listing.invalid.map((item) => ({ file: basename(item.path), errors: item.errors }));
    const editions = packages.flatMap((item) => item.editions);
    // Nothing found is not a pass: a generator looping on the exit code must not accept what was never checked.
    const ok = packages.length + invalid.length > 0 && invalid.length === 0 && editions.every((edition) => edition.runs);
    const needsSettings = [...new Set(editions.flatMap((edition) => edition.needsSettings ?? []))].sort();
    return { packages, invalid, ok, ready: ok && editions.every((edition) => edition.state === "runs"), needsSettings };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

const SETTINGS_NAMES: Record<string, string> = {
  "notched.council.json": "Council settings",
  "notched.supervisor.json": "Supervisor settings",
};

const settingsText = (files: string[]) => files.map((file) => (SETTINGS_NAMES[file] ? `${SETTINGS_NAMES[file]} (${file})` : file)).join(" and ");

/** Plain lines for the terminal. */
export function describeProfileCheck(result: ProfileCheckResult): string[] {
  const lines: string[] = [];
  for (const item of result.invalid) lines.push(`INVALID ${item.file}: ${item.errors.slice(0, 5).join(" ")}`);
  for (const item of result.packages) {
    lines.push(`${item.profileId} ${item.version} (${item.format})`);
    for (const edition of item.editions) {
      if (edition.state === "runs") lines.push(`  runs        ${edition.editionId}`);
      else if (edition.state === "needs-setup") {
        const files = edition.needsSettings ?? [];
        lines.push(`  needs setup ${edition.editionId}: valid; runs here once ${settingsText(files)} ${files.length === 1 ? "is" : "are"} in the project or in Notched's per-machine folder.`);
      }
      else lines.push(`  CAN'T RUN   ${edition.editionId}: ${edition.reason}`);
      for (const note of edition.notes ?? []) lines.push(`              note: ${note}`);
    }
  }
  if (result.packages.length === 0 && result.invalid.length === 0) lines.push("No Profile packages found, so nothing was checked.");
  if (!result.ok) lines.push("Not every package is valid and runnable by the Claude Code hook (see above).");
  else if (result.ready) lines.push("All valid, and every strictness level runs in Claude Code here.");
  else {
    const count = result.packages.reduce((sum, item) => sum + item.editions.filter((edition) => edition.state === "needs-setup").length, 0);
    lines.push(`All valid, and the Claude Code hook can run every strictness level. ${count === 1 ? "1 level needs" : `${count} levels need`} ${settingsText(result.needsSettings)}, which this machine does not have yet; that is a setup step here, not a problem in the Profiles (use --project <dir> to check against a project that has them).`);
  }
  return lines;
}
