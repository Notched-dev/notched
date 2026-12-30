import { levelName, type LibraryEntry, type LibraryEntryV2 } from "@notched/profiles";

type Entry = LibraryEntry | LibraryEntryV2;

const versionParts = (version: string) => version.split(".").map(Number) as [number, number];
const newerFirst = (a: Entry, b: Entry) => versionParts(b.version)[0] - versionParts(a.version)[0] || versionParts(b.version)[1] - versionParts(a.version)[1];

/**
 * Finds an edition by id, optionally `<id>@<version>`. Versions of one Profile share edition ids, so without a version
 * the newest is chosen and the others are named, never picked silently by library order.
 */
export function findEdition(entries: readonly Entry[], arg: string): { entry: Entry; item: Entry["intensities"][number]; otherVersions: string[] } | undefined {
  const at = arg.lastIndexOf("@");
  const [editionId, version] = at > 0 && /^\d+\.\d+$/.test(arg.slice(at + 1)) ? [arg.slice(0, at), arg.slice(at + 1)] : [arg, undefined];
  const matches = entries
    .flatMap((entry) => entry.intensities.filter((item) => item.editionId === editionId).map((item) => ({ entry, item })))
    .sort((a, b) => newerFirst(a.entry, b.entry));
  const match = version ? matches.find((item) => item.entry.version === version) : matches[0];
  if (!match) return undefined;
  return { ...match, otherVersions: matches.filter((item) => item !== match).map((item) => item.entry.version) };
}

/** The Profile a project falls back to when its own has no edition of the kind asked for. */
export const GENERAL_PROFILE_ID = "general";

/**
 * `notched use --edition <id>` (the plugin's /notched:light, :standard, :strict): the same Profile and version the
 * project follows now, in another of its editions. When that Profile has no such edition, or the project follows
 * none, it is General's newest version, and `note` says why, so a project never leaves its Profile without being told.
 */
export function editionInCurrentProfile(
  entries: readonly Entry[],
  current: { profileId: string; version: string } | undefined,
  editionKind: string,
): { arg: string; note?: string } | undefined {
  const own = current ? entries.find((entry) => entry.profileId === current.profileId && entry.version === current.version) : undefined;
  const item = own?.intensities.find((intensity) => intensity.id === editionKind);
  if (own && item) return { arg: `${item.editionId}@${own.version}` };
  const general = entries.filter((entry) => entry.profileId === GENERAL_PROFILE_ID && !entry.retired).sort(newerFirst)[0];
  const fallback = general?.intensities.find((intensity) => intensity.id === editionKind);
  if (!general || !fallback) return undefined;
  if (!current) return { arg: `${fallback.editionId}@${general.version}` };
  if (!own) return { arg: `${fallback.editionId}@${general.version}`, note: `The Profile this project follows (${current.profileId} ${current.version}) is not in the library, so this switches the project to General.` };
  const has = own.intensities.map((intensity) => intensity.label).join(", ");
  return { arg: `${fallback.editionId}@${general.version}`, note: `${own.displayName} ${own.version} has no ${levelName(editionKind, `${editionKind} edition`)} (it has ${has}), so this switches the project to General.` };
}
