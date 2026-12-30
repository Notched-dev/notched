import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

export const BENCH_CONFIG_FILE = "notched.bench.json";
export interface BenchRunConfiguration {
  id: string;
  councilConfigFile: string;
  supervisorConfigFile: string;
  openrouterModel?: string;
  jevModel?: string;
  supervisorModel?: string;
  planningJudgeModel: string;
  groundingModel?: string;
  triageProvider: "auto";
  triageThreshold?: number;
  grounding: "on" | "off";
  /** Give Council each planning case's project notes. Default on; off measures what the notes add. */
  projectNotes?: "on" | "off";
  /** A Council panel (members' personas and prompts, optional judge prompt) to plan with instead of the built-in prompts. */
  councilPanelFile?: string;
}
export interface BenchConfig {
  schemaVersion: "notched.bench-config/1";
  maxCostUsd: number;
  estimate: {
    inputTokensPerCall: number;
    outputTokensPerCall: number;
    openrouterInputUsdPerMillion: number;
    openrouterOutputUsdPerMillion: number;
    unreportedUsdPerThousandTokens: number;
  };
  configurations: BenchRunConfiguration[];
}

const MODEL = /^[a-z0-9][a-z0-9._:-]*(?:\/[a-z0-9][a-z0-9._:-]*)?$/;
export async function loadBenchConfig(path: string): Promise<BenchConfig> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  const result = validateBenchConfig(value);
  if (!result.config) throw new Error(`Invalid bench config: ${result.errors.join(" ")}`);
  return result.config;
}

export function selectBenchConfiguration(config: BenchConfig, id?: string): BenchRunConfiguration {
  const selected = id ? config.configurations.find((item) => item.id === id) : config.configurations[0];
  if (!selected) throw new Error(id ? `Unknown bench configuration '${id}'.` : "Bench config has no configuration.");
  return selected;
}

export function validateBenchConfig(value: unknown): { config?: BenchConfig; errors: string[] } {
  const errors: string[] = [];
  if (!record(value)) return { errors: ["Bench config must be an object."] };
  exactKeys(value, ["schemaVersion", "maxCostUsd", "estimate", "configurations"], "config", errors);
  if (value.schemaVersion !== "notched.bench-config/1") errors.push("schemaVersion must be 'notched.bench-config/1'.");
  finiteRange(value.maxCostUsd, 0.000001, 100, "maxCostUsd", errors);
  if (!record(value.estimate)) errors.push("estimate must be an object.");
  const estimate = record(value.estimate) ? value.estimate : {};
  exactKeys(estimate, ["inputTokensPerCall", "outputTokensPerCall", "openrouterInputUsdPerMillion", "openrouterOutputUsdPerMillion", "unreportedUsdPerThousandTokens"], "estimate", errors);
  integerRange(estimate.inputTokensPerCall, 1, 100_000, "estimate.inputTokensPerCall", errors);
  integerRange(estimate.outputTokensPerCall, 1, 16_384, "estimate.outputTokensPerCall", errors);
  for (const key of ["openrouterInputUsdPerMillion", "openrouterOutputUsdPerMillion", "unreportedUsdPerThousandTokens"]) finiteRange(estimate[key], 0, 1000, `estimate.${key}`, errors);
  if (!Array.isArray(value.configurations) || value.configurations.length < 1 || value.configurations.length > 10) errors.push("configurations must contain 1 to 10 entries.");
  const configurations: BenchRunConfiguration[] = [];
  const configIds = new Set<string>();
  if (Array.isArray(value.configurations)) for (const [index, raw] of value.configurations.entries()) {
    const field = `configurations[${index}]`;
    if (!record(raw)) { errors.push(`${field} must be an object.`); continue; }
    exactKeys(raw, ["id", "councilConfigFile", "supervisorConfigFile", "openrouterModel", "jevModel", "supervisorModel", "planningJudgeModel", "groundingModel", "triageProvider", "triageThreshold", "grounding", "projectNotes", "councilPanelFile"], field, errors);
    if (!isId(raw.id) || configIds.has(raw.id)) errors.push(`${field}.id must be a unique stable ID.`); else configIds.add(raw.id);
    for (const key of ["councilConfigFile", "supervisorConfigFile"]) if (!safeRelativeFile(raw[key])) errors.push(`${field}.${key} must be a project-relative JSON path without traversal.`);
    for (const key of ["openrouterModel", "jevModel", "supervisorModel", "planningJudgeModel", "groundingModel"]) if (raw[key] !== undefined && (typeof raw[key] !== "string" || !MODEL.test(raw[key]))) errors.push(`${field}.${key} must be a provider model ID.`);
    if (typeof raw.planningJudgeModel !== "string" || !MODEL.test(raw.planningJudgeModel)) errors.push(`${field}.planningJudgeModel is required.`);
    if (raw.triageProvider !== "auto") errors.push(`${field}.triageProvider must be auto; Council selects Jev when its key is available, otherwise OpenRouter.`);
    if (raw.triageThreshold !== undefined) finiteRange(raw.triageThreshold, 0.5, 1, `${field}.triageThreshold`, errors);
    if (raw.grounding !== "on" && raw.grounding !== "off") errors.push(`${field}.grounding must be on or off.`);
    if (raw.projectNotes !== undefined && raw.projectNotes !== "on" && raw.projectNotes !== "off") errors.push(`${field}.projectNotes must be on or off.`);
    if (raw.councilPanelFile !== undefined && !safeRelativeFile(raw.councilPanelFile)) errors.push(`${field}.councilPanelFile must be a project-relative JSON path without traversal.`);
    if (isId(raw.id) && safeRelativeFile(raw.councilConfigFile) && safeRelativeFile(raw.supervisorConfigFile) && typeof raw.planningJudgeModel === "string" && MODEL.test(raw.planningJudgeModel) && raw.triageProvider === "auto" && (raw.grounding === "on" || raw.grounding === "off")) {
      configurations.push({ id: raw.id, councilConfigFile: raw.councilConfigFile, supervisorConfigFile: raw.supervisorConfigFile,
        ...(typeof raw.openrouterModel === "string" ? { openrouterModel: raw.openrouterModel } : {}),
        ...(typeof raw.jevModel === "string" ? { jevModel: raw.jevModel } : {}),
        ...(typeof raw.supervisorModel === "string" ? { supervisorModel: raw.supervisorModel } : {}),
        planningJudgeModel: raw.planningJudgeModel,
        ...(typeof raw.groundingModel === "string" ? { groundingModel: raw.groundingModel } : {}),
        triageProvider: raw.triageProvider as BenchRunConfiguration["triageProvider"],
        ...(typeof raw.triageThreshold === "number" ? { triageThreshold: raw.triageThreshold } : {}), grounding: raw.grounding,
        ...(raw.projectNotes === "on" || raw.projectNotes === "off" ? { projectNotes: raw.projectNotes } : {}),
        ...(typeof raw.councilPanelFile === "string" ? { councilPanelFile: raw.councilPanelFile } : {}) });
    }
  }
  if (errors.length) return { errors };
  return { config: { schemaVersion: "notched.bench-config/1", maxCostUsd: value.maxCostUsd as number,
    estimate: estimate as unknown as BenchConfig["estimate"], configurations }, errors };
}

function safeRelativeFile(value: unknown): value is string { return typeof value === "string" && value.endsWith(".json") && value.length <= 240 && !value.startsWith("/") && !/^[A-Za-z]:/.test(value) && !value.split(/[\\/]/).includes(".."); }
function exactKeys(object: Record<string, unknown>, allowed: string[], path: string, errors: string[]): void { for (const key of Object.keys(object)) if (!allowed.includes(key)) errors.push(`${path}.${key} is not permitted.`); }
function record(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function isId(value: unknown): value is string { return typeof value === "string" && /^[a-z][a-z0-9._-]{0,79}$/.test(value); }
function integerRange(value: unknown, min: number, max: number, field: string, errors: string[]): void { if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) errors.push(`${field} must be an integer from ${min} to ${max}.`); }
function finiteRange(value: unknown, min: number, max: number, field: string, errors: string[]): void { if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) errors.push(`${field} must be a number from ${min} to ${max}.`); }
