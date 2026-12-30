import { readFile } from "node:fs/promises";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const CHECK_CONFIG_FILE = "notched.config.json";
export const CHECK_CONFIG_SCHEMA = "notched.checks/1" as const;
export const DEFAULT_OUTPUT_LIMIT = 1_048_576;
export const MAX_CHECK_TIMEOUT_MS = 3_600_000;

const STABLE_ID = /^[a-z][a-z0-9._-]*$/;

export interface ProjectCheck {
  id: string;
  command: string[];
  workingDirectory: string;
  timeoutMs: number;
  supportsRequirements: string[];
  /** Set by detection, never read from a config file: Notched found this check, nobody chose it. */
  detected?: boolean;
}

export interface ProjectChecksConfig {
  schemaVersion: typeof CHECK_CONFIG_SCHEMA;
  checks: ProjectCheck[];
}

export interface ConfigValidation {
  config?: ProjectChecksConfig;
  errors: string[];
}

export async function loadProjectChecks(projectRoot: string): Promise<ProjectChecksConfig> {
  const root = realpathSync(projectRoot);
  const configPath = resolve(root, CHECK_CONFIG_FILE);
  const parsed: unknown = JSON.parse(await readFile(configPath, "utf8"));
  const validation = validateProjectChecksConfig(parsed, root);
  if (!validation.config) throw new Error(`Invalid ${CHECK_CONFIG_FILE}: ${validation.errors.join(" ")}`);
  return validation.config;
}

export function validateProjectChecksConfig(value: unknown, projectRoot: string): ConfigValidation {
  const errors: string[] = [];
  if (!isRecord(value)) return { errors: ["config must be a JSON object."] };
  rejectUnknownKeys(value, ["schemaVersion", "checks"], "config", errors);
  if (value.schemaVersion !== CHECK_CONFIG_SCHEMA) errors.push(`schemaVersion must be '${CHECK_CONFIG_SCHEMA}'.`);
  if (!Array.isArray(value.checks) || value.checks.length === 0) {
    errors.push("checks must be a non-empty array.");
    return { errors };
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(projectRoot);
  } catch {
    return { errors: [...errors, "project root must exist."] };
  }
  const checks: ProjectCheck[] = [];
  const ids = new Set<string>();
  value.checks.forEach((raw: unknown, index: number) => {
    const label = `checks[${index}]`;
    if (!isRecord(raw)) {
      errors.push(`${label} must be an object.`);
      return;
    }
    rejectUnknownKeys(raw, ["id", "command", "workingDirectory", "timeoutMs", "supportsRequirements"], label, errors);
    if (typeof raw.id !== "string" || !STABLE_ID.test(raw.id)) errors.push(`${label}.id must be a stable lowercase technical id.`);
    else if (ids.has(raw.id)) errors.push(`${label}.id '${raw.id}' is duplicated.`);
    else ids.add(raw.id);

    if (!Array.isArray(raw.command) || raw.command.length === 0 || !raw.command.every(isNonEmptyString)) {
      errors.push(`${label}.command must be a non-empty argv array of non-empty strings.`);
    }
    if (!Number.isSafeInteger(raw.timeoutMs) || (raw.timeoutMs as number) < 1 || (raw.timeoutMs as number) > MAX_CHECK_TIMEOUT_MS) {
      errors.push(`${label}.timeoutMs must be an integer between 1 and ${MAX_CHECK_TIMEOUT_MS}.`);
    }

    const workingDirectory = raw.workingDirectory === undefined ? "." : raw.workingDirectory;
    let resolvedWorkingDirectory: string | undefined;
    if (typeof workingDirectory !== "string" || !workingDirectory.trim()) {
      errors.push(`${label}.workingDirectory must be a non-empty relative path.`);
    } else if (isAbsolute(workingDirectory) || isWindowsAbsolute(workingDirectory)) {
      errors.push(`${label}.workingDirectory must be relative to the project root.`);
    } else {
      const candidate = resolve(canonicalRoot, workingDirectory);
      if (!isInside(canonicalRoot, candidate)) {
        errors.push(`${label}.workingDirectory escapes the project root.`);
      } else {
        try {
          const real = realpathSync(candidate);
          if (!isInside(canonicalRoot, real)) errors.push(`${label}.workingDirectory resolves outside the project root.`);
          else if (!statSync(real).isDirectory()) errors.push(`${label}.workingDirectory must be a directory.`);
          else resolvedWorkingDirectory = real;
        } catch {
          errors.push(`${label}.workingDirectory must exist inside the project root.`);
        }
      }
    }

    let supportsRequirements: string[] = [];
    if (raw.supportsRequirements !== undefined) {
      if (!Array.isArray(raw.supportsRequirements) || !raw.supportsRequirements.every(isNonEmptyString)) {
        errors.push(`${label}.supportsRequirements must be an array of non-empty strings.`);
      } else {
        supportsRequirements = raw.supportsRequirements;
        if (supportsRequirements.some((id) => !STABLE_ID.test(id))) errors.push(`${label}.supportsRequirements contains an invalid Requirement id.`);
        if (new Set(supportsRequirements).size !== supportsRequirements.length) errors.push(`${label}.supportsRequirements contains duplicate IDs.`);
      }
    }

    if (
      typeof raw.id === "string" && STABLE_ID.test(raw.id) &&
      Array.isArray(raw.command) && raw.command.length > 0 && raw.command.every(isNonEmptyString) &&
      Number.isSafeInteger(raw.timeoutMs) && (raw.timeoutMs as number) >= 1 && (raw.timeoutMs as number) <= MAX_CHECK_TIMEOUT_MS &&
      resolvedWorkingDirectory !== undefined &&
      (raw.supportsRequirements === undefined || (Array.isArray(raw.supportsRequirements) && raw.supportsRequirements.every(isNonEmptyString) && supportsRequirements.every((id) => STABLE_ID.test(id)) && new Set(supportsRequirements).size === supportsRequirements.length))
    ) {
      checks.push({
        id: raw.id,
        command: [...raw.command],
        workingDirectory: resolvedWorkingDirectory,
        timeoutMs: raw.timeoutMs as number,
        supportsRequirements: [...supportsRequirements],
      });
    }
  });

  return errors.length === 0 ? { config: { schemaVersion: CHECK_CONFIG_SCHEMA, checks }, errors } : { errors };
}

function rejectUnknownKeys(record: Record<string, unknown>, allowed: string[], path: string, errors: string[]): void {
  const permitted = new Set(allowed);
  for (const key of Object.keys(record)) if (!permitted.has(key)) errors.push(`${path}.${key} is not a permitted field.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isWindowsAbsolute(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value) || /^\\\\/.test(value);
}

function isInside(root: string, candidate: string): boolean {
  const pathFromRoot = relative(root, candidate);
  return pathFromRoot === "" || (!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== ".." && !isAbsolute(pathFromRoot));
}
