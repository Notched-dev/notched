import { createHash } from "node:crypto";
import { canonicalizeJson } from "@notched/contracts";

export type ProfileRole = "council" | "builder" | "supervisor" | "jev" | "evaluator" | "gate";

export interface ProfileStep {
  id: string;
  role: ProfileRole;
  instruction: string;
  mandatory: boolean;
  requiredCapabilities: string[];
  /** Optional plain-words description of what this step does, for the library and Desktop. */
  summary?: string;
  /**
   * Optional settings for this block, read by whatever runs the step's role. Flat: lowercase keys, string, number, or
   * boolean values. A runner fails preflight on a value it does not understand for a key it knows.
   */
  settings?: Record<string, string | number | boolean>;
}

export interface ProfileIntensity {
  id: string;
  label: string;
  steps: ProfileStep[];
}

export interface ProfilePackage {
  schemaVersion: "notched.profile/1";
  id: string;
  version: string;
  displayName: string;
  defaultIntensityId: string;
  intensityVariants: ProfileIntensity[];
  metadata?: ProfileMetadata;
}

/**
 * Where a Profile may run. Recorded per call on receipts; declared here so a Profile can restrict it. Official BYOK
 * was dropped on 2026-12-05: an Official Profile runs on Hosted, and extra allowance is bought
 * on top of a plan. Receipt formats keep `official-byok` as a reserved value that nothing writes.
 */
export type ExecutionMode = "local" | "hosted";
export const EXECUTION_MODES: readonly ExecutionMode[] = ["local", "hosted"];

/** The error for a Profile that still declares a dropped execution mode, or undefined. */
export function droppedModeError(value: unknown): string | undefined {
  return Array.isArray(value) && value.includes("official-byok")
    ? "Profile metadata 'executionModes' lists 'official-byok', which Notched dropped on 2026-12-05; an Official Profile runs on 'hosted'."
    : undefined;
}

export interface ProfileMetadata {
  publisherId?: string;
  description?: string;
  /** The kind of project this Profile is made for, as a stable id (for example general, web, data). */
  sector?: string;
  /**
   * Where this Profile may run. Absent means local only. An Official Profile whose instructions must stay protected
   * lists only hosted.
   */
  executionModes?: ExecutionMode[];
  /** One line for the library card: what this Profile is for. At most 160 characters, no line breaks. */
  summary?: string;
  /** What kinds of work it is made for, as stable ids (for example bug-fixing, refactoring, tests). At most 8. */
  useCases?: string[];
  /** Free search words, as stable ids (for example typescript, monorepo). At most 12. */
  tags?: string[];
}

export const MAX_SUMMARY_LENGTH = 160;
export const MAX_USE_CASES = 8;
export const MAX_TAGS = 12;
const MAX_ID_LIST_ITEM_LENGTH = 32;

export interface ProfileSelectionRequest {
  profileId: string;
  version: string;
  intensityId?: string;
}

export interface ResolvedProfileSelection {
  profileId: string;
  version: string;
  intensityId: string;
  intensityLabel: string;
  packageHash: string;
  package: ProfilePackage;
  intensity: ProfileIntensity;
}

export interface ProfileValidation {
  valid: boolean;
  errors: string[];
  packageHash?: string;
}

const PROFILE_VERSION = /^\d+\.\d+$/;
const STABLE_ID = /^[a-z][a-z0-9._-]*$/;
const PROFILE_ROLES = new Set<ProfileRole>(["council", "builder", "supervisor", "jev", "evaluator", "gate"]);

export function validateProfilePackage(profile: ProfilePackage): ProfileValidation {
  if (!profile || typeof profile !== "object") return { valid: false, errors: ["Profile package must be a JSON object."] };
  const errors: string[] = [];
  if (profile.schemaVersion !== "notched.profile/1") errors.push("Unsupported Profile package schemaVersion.");
  if (!isStableId(profile.id)) errors.push("Profile id must be a stable lowercase technical id.");
  if (typeof profile.version !== "string" || !PROFILE_VERSION.test(profile.version)) errors.push("Profile version must use MAJOR.MINOR, for example 1.0.");
  if (typeof profile.displayName !== "string" || !profile.displayName.trim()) errors.push("Profile displayName is required.");
  if (!Array.isArray(profile.intensityVariants)) return { valid: false, errors: ["intensityVariants must be an array."] };
  if (profile.intensityVariants.length === 0) errors.push("At least one independently executable intensity is required.");

  const intensityIds = new Set<string>();
  const stepIds = new Set<string>();
  for (const intensity of profile.intensityVariants) {
    if (!intensity || typeof intensity !== "object") {
      errors.push("Each intensity variant must be an object.");
      continue;
    }
    if (!isStableId(intensity.id)) errors.push(`Intensity '${intensity.id}' must use a stable lowercase technical id.`);
    if (intensityIds.has(intensity.id)) errors.push(`Duplicate intensity id '${intensity.id}'.`);
    intensityIds.add(intensity.id);
    if (typeof intensity.label !== "string" || !intensity.label.trim()) errors.push(`Intensity '${intensity.id}' needs a display label.`);
    if (!Array.isArray(intensity.steps)) {
      errors.push(`Intensity '${intensity.id}' steps must be an array.`);
      continue;
    }
    if (intensity.steps.length === 0) errors.push(`Intensity '${intensity.id}' must define its own executable steps.`);
    for (const step of intensity.steps) {
      if (!step || typeof step !== "object") {
        errors.push(`Intensity '${intensity.id}' contains a malformed step.`);
        continue;
      }
      const qualifiedId = `${intensity.id}:${step.id}`;
      if (!isStableId(step.id)) errors.push(`Step '${qualifiedId}' must use a stable lowercase technical id.`);
      if (stepIds.has(qualifiedId)) errors.push(`Duplicate step id '${qualifiedId}'.`);
      stepIds.add(qualifiedId);
      if (typeof step.role !== "string" || !PROFILE_ROLES.has(step.role)) errors.push(`Step '${qualifiedId}' has an invalid role.`);
      if (typeof step.mandatory !== "boolean") errors.push(`Step '${qualifiedId}' mandatory must be a boolean.`);
      if (typeof step.instruction !== "string" || !step.instruction.trim()) errors.push(`Step '${qualifiedId}' needs an instruction.`);
      if (step.summary !== undefined && (typeof step.summary !== "string" || !step.summary.trim() || step.summary.length > 300)) errors.push(`Step '${qualifiedId}' summary must be a non-empty string of at most 300 characters when present.`);
      validateStepSettings(step.settings, qualifiedId, errors);
      if (!Array.isArray(step.requiredCapabilities)) {
        errors.push(`Step '${qualifiedId}' requiredCapabilities must be an array.`);
      } else if (step.requiredCapabilities.some((capability) => typeof capability !== "string" || capability.length === 0)) {
        errors.push(`Step '${qualifiedId}' contains an invalid capability id.`);
      } else if (new Set(step.requiredCapabilities).size !== step.requiredCapabilities.length) {
        errors.push(`Step '${qualifiedId}' repeats a required capability.`);
      }
    }
  }
  if (!isStableId(profile.defaultIntensityId) || !intensityIds.has(profile.defaultIntensityId)) errors.push("defaultIntensityId must identify a declared intensity.");
  validateMetadata(profile.metadata, errors);
  if (errors.length > 0) return { valid: false, errors };
  return { valid: true, errors, packageHash: hashProfilePackage(profile) };
}

const MAX_SETTINGS = 20;
const MAX_SETTING_TEXT = 200;

function validateStepSettings(settings: unknown, qualifiedId: string, errors: string[]): void {
  if (settings === undefined) return;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    errors.push(`Step '${qualifiedId}' settings must be an object when present.`);
    return;
  }
  const entries = Object.entries(settings);
  if (entries.length > MAX_SETTINGS) errors.push(`Step '${qualifiedId}' has more than ${MAX_SETTINGS} settings.`);
  for (const [key, value] of entries) {
    if (!isStableId(key)) errors.push(`Step '${qualifiedId}' setting '${key}' must use a stable lowercase technical id.`);
    const ok =
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.length > 0 && value.length <= MAX_SETTING_TEXT);
    if (!ok) errors.push(`Step '${qualifiedId}' setting '${key}' must be a boolean, a finite number, or a string of 1 to ${MAX_SETTING_TEXT} characters.`);
  }
}

/** Technical ids must be strings; RegExp.test would otherwise coerce values such as null or ["id"]. */
function isStableId(value: unknown): value is string {
  return typeof value === "string" && STABLE_ID.test(value);
}

function validateMetadata(metadata: unknown, errors: string[]): void {
  if (metadata === undefined) return;
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    errors.push("Profile metadata must be an object when present.");
    return;
  }
  for (const [key, value] of Object.entries(metadata)) {
    if (key === "publisherId" || key === "description") {
      if (typeof value !== "string") errors.push(`Profile metadata '${key}' must be a string.`);
    } else if (key === "sector") {
      if (!isStableId(value)) errors.push("Profile metadata 'sector' must be a stable lowercase technical id.");
    } else if (key === "summary") {
      if (typeof value !== "string" || !value.trim() || value.length > MAX_SUMMARY_LENGTH || /[\r\n]/.test(value)) {
        errors.push(`Profile metadata 'summary' must be one line of at most ${MAX_SUMMARY_LENGTH} characters.`);
      }
    } else if (key === "useCases" || key === "tags") {
      const limit = key === "useCases" ? MAX_USE_CASES : MAX_TAGS;
      if (
        !Array.isArray(value) ||
        value.length > limit ||
        value.some((item) => !isStableId(item) || (item as string).length > MAX_ID_LIST_ITEM_LENGTH) ||
        new Set(value).size !== value.length
      ) {
        errors.push(`Profile metadata '${key}' must be a list of at most ${limit} distinct stable lowercase ids (each at most ${MAX_ID_LIST_ITEM_LENGTH} characters).`);
      }
    } else if (key === "executionModes") {
      if (!Array.isArray(value) || value.length === 0 || value.some((mode) => !EXECUTION_MODES.includes(mode as ExecutionMode)) || new Set(value).size !== value.length) {
        errors.push(droppedModeError(value) ?? `Profile metadata 'executionModes' must be a non-empty list of distinct values from: ${EXECUTION_MODES.join(", ")}.`);
      }
    } else {
      errors.push(`Unknown Profile metadata field '${key}'.`);
    }
  }
}

export function hashProfilePackage(profile: ProfilePackage): string {
  const digest = createHash("sha256").update(canonicalizeJson(profile), "utf8").digest("hex");
  return `sha256:${digest}`;
}

export function resolveProfileSelection(
  request: ProfileSelectionRequest,
  profile: ProfilePackage,
): ResolvedProfileSelection {
  const validation = validateProfilePackage(profile);
  if (!validation.valid) throw new Error(`Invalid Profile package: ${validation.errors.join(" ")}`);
  if (request.profileId !== profile.id) throw new Error(`Requested Profile '${request.profileId}' does not match package '${profile.id}'.`);
  if (request.version !== profile.version) throw new Error(`Requested version '${request.version}' does not match package '${profile.version}'.`);

  const intensityId = request.intensityId ?? profile.defaultIntensityId;
  const intensity = profile.intensityVariants.find((candidate) => candidate.id === intensityId);
  if (!intensity) throw new Error(`Profile '${profile.id}@${profile.version}' has no intensity '${intensityId}'.`);
  return {
    profileId: profile.id,
    version: profile.version,
    intensityId: intensity.id,
    intensityLabel: intensity.label,
    packageHash: validation.packageHash!,
    package: structuredClone(profile),
    intensity: structuredClone(intensity),
  };
}
