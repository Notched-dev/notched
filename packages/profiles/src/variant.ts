import { canonicalizeJson } from "@notched/contracts";
import type { ProfilePackageV2 } from "./profileV2.js";

/**
 * What changed between two v2 packages, as field paths in the same style `variantOf.changed` uses:
 * object keys joined with dots (`blocks.plan.members`), editions by their id (`editions.strict.onStop`), and any other
 * list as one value (`blocks.plan.members`, not per item). A field added or removed is reported at its own path.
 * The bench uses this to measure one change at a time; validating a single package cannot resolve it.
 */
export function diffProfilePackages(base: ProfilePackageV2, variant: ProfilePackageV2): string[] {
  const paths: string[] = [];
  diff(normalize(base), normalize(variant), "", paths);
  return paths.sort();
}

/** Fields that identify the package rather than change its method; a variant always differs in these. */
const BOOKKEEPING = ["id", "displayName", "metadata.summary", "metadata.tags", "variantOf"];

export interface VariantCheck {
  /** True when the declared paths match the real differences. */
  ok: boolean;
  /** Real differences no declared path covers. */
  undeclared: string[];
  /** Declared paths under which nothing changed. */
  unchanged: string[];
  /** The variant does not name this base (id or version differ), or declares no variantOf. */
  wrongBase?: string;
}

/**
 * Whether `variant.variantOf.changed` matches what really differs from `base`, bookkeeping fields ignored. A declared
 * path covers a real difference at the same path, below it (`blocks.plan` covers `blocks.plan.members`), or above it
 * (`blocks.plan.members.0` is never produced, so `blocks.plan.members` covers a change inside that list).
 */
export function checkVariantOf(variant: ProfilePackageV2, base: ProfilePackageV2): VariantCheck {
  const declared = variant.variantOf?.changed ?? [];
  const wrongBase = !variant.variantOf
    ? "The package declares no variantOf."
    : variant.variantOf.id !== base.id || variant.variantOf.version !== base.version
      ? `variantOf names ${variant.variantOf.id}@${variant.variantOf.version}, not ${base.id}@${base.version}.`
      : undefined;
  // A missing metadata counts as an empty one here, so adding only bookkeeping fields (a summary, tags) is bookkeeping.
  const withMetadata = (profile: ProfilePackageV2): ProfilePackageV2 => ({ ...profile, metadata: profile.metadata ?? {} });
  const real = diffProfilePackages(withMetadata(base), withMetadata(variant)).filter((path) => !BOOKKEEPING.some((field) => path === field || path.startsWith(`${field}.`)));
  const covers = (declaredPath: string, realPath: string) =>
    realPath === declaredPath || realPath.startsWith(`${declaredPath}.`) || declaredPath.startsWith(`${realPath}.`);
  const undeclared = real.filter((path) => !declared.some((item) => covers(item, path)));
  const unchanged = declared.filter((item) => !real.some((path) => covers(item, path)));
  return { ok: !wrongBase && undeclared.length === 0 && unchanged.length === 0, undeclared, unchanged, ...(wrongBase ? { wrongBase } : {}) };
}

/** Editions become an object keyed by id, so their paths name the edition rather than its position. */
function normalize(profile: ProfilePackageV2): Record<string, unknown> {
  const value = structuredClone(profile) as unknown as Record<string, unknown>;
  if (Array.isArray(value.editions)) {
    const byId: Record<string, unknown> = {};
    for (const edition of value.editions as Array<{ id: string }>) byId[edition.id] = edition;
    value.editions = byId;
  }
  return value;
}

function diff(a: unknown, b: unknown, path: string, out: string[]): void {
  if (isRecord(a) && isRecord(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const next = path ? `${path}.${key}` : key;
      if (!(key in a) || !(key in b)) out.push(next);
      else diff(a[key], b[key], next, out);
    }
    return;
  }
  // Lists and values compare by content, the way the package hash does: key order inside them does not matter.
  if (sameValue(a, b) === false) out.push(path);
}

/** Equal by content (key order ignored), as the package hash sees it; values canonical JSON cannot hold compare as text. */
function sameValue(a: unknown, b: unknown): boolean {
  try {
    return canonicalizeJson(a) === canonicalizeJson(b);
  } catch {
    return JSON.stringify(a) === JSON.stringify(b);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
