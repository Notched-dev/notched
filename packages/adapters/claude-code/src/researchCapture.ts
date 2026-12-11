import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { notchedHome, projectKey } from "@notched/home";

/**
 * Research capture: for the projects the user chooses, Notched keeps the full evidence of each gated run for a while,
 * so a real run can become a bench case. Off by default.
 *
 * Why it is separate from the receipt: a receipt is kept for good and holds no source, prompt text, or credentials
 * (see docs/receipt-format.md). A capture holds exactly that material: the prompt text, the diff, check output, the
 * agent's claims, and the verdicts. So it lives outside every project (in Notched's per-machine folder), it is never
 * sent anywhere by this code, and it expires: each file carries `keepUntil`, and expired files are deleted the next
 * time a capture is written or `notched research purge` runs. The receipt stays; the evidence behind it goes.
 *
 * The capture links to its receipt by run ID, attempt, and the receipt's content digest. It does not prove anything
 * the receipt does not: it is local, unsigned research data.
 */
export const RESEARCH_SETTINGS_FILE = "notched.research.json";
export const RESEARCH_SETTINGS_SCHEMA = "notched.research/1";
export const RESEARCH_CAPTURE_SCHEMA = "notched.research-capture/1";
export const RESEARCH_PROMPT_SCHEMA = "notched.research-prompt/1";
export const DEFAULT_KEEP_DAYS = 30;
export const MAX_KEEP_DAYS = 365;
const DAY_MS = 86_400_000;

export interface ResearchSettings {
  schema: typeof RESEARCH_SETTINGS_SCHEMA;
  /** "all" for every project on this machine, or the project folders to capture. */
  projects: "all" | string[];
  /** How long a capture is kept, in whole days (1 to 365). */
  keepDays: number;
}

export interface CapturedEvidence {
  changedFiles: string[];
  diff: string;
  diffTruncated: boolean;
  checks: Array<{ id: string; status: "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED"; exitCode?: number; outputTail: string }>;
  toolEvents: Array<{ tool: string; path?: string; command?: string }>;
}

export interface ResearchCapture {
  schema: typeof RESEARCH_CAPTURE_SCHEMA;
  runId: string;
  attempt: number;
  flowId?: string;
  /** The project folder, as a stable key for this machine. */
  project: string;
  capturedAt: string;
  keepUntil: string;
  profile: { id: string; version: string; intensityId: string; packageHash: string };
  /** The user's prompt. Absent when it was not kept (capture was off when the prompt arrived). */
  prompt?: string;
  /** "required": the Gate held the agent to these to-dos; "advisory": guidance only. */
  requirementsKind: "required" | "advisory" | "none";
  requirements: Array<{ id: string; description: string }>;
  /** The agent's reported results, OUT_OF_SCOPE included. */
  claims: Array<{ requirementId: string; status: "PASS" | "FAIL" | "UNKNOWN" | "OUT_OF_SCOPE"; summary: string }>;
  /** The evidence in the shape Supervisor's final review reads it, whether or not the edition ran that review. */
  evidence: CapturedEvidence;
  verdicts: {
    gate: "PASS" | "FAIL" | "UNKNOWN";
    /** Every evaluator result in the receipt (a Profile's model review, Supervisor's final review). */
    evaluators: Array<{ id: string; status: string; summary: string }>;
    /** Supervisor's final review findings, when the edition ran it. A model's judgment, not a right answer. */
    review?: Array<{ requirementId: string; status: string; reason: string }>;
  };
  receipt: { path: string; digest: string };
}

export type ResearchSettingsRead = { state: "off" } | { state: "ok"; settings: ResearchSettings; path: string } | { state: "invalid"; path: string; errors: string[] };

export function validateResearchSettings(value: unknown): { settings?: ResearchSettings; errors: string[] } {
  const errors: string[] = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) return { errors: ["The research settings must be a JSON object."] };
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!["schema", "projects", "keepDays"].includes(key)) errors.push(`Unknown field '${key}'.`);
  if (record.schema !== RESEARCH_SETTINGS_SCHEMA) errors.push(`schema must be "${RESEARCH_SETTINGS_SCHEMA}".`);
  const projects = record.projects;
  if (projects !== "all" && !(Array.isArray(projects) && projects.every((item) => typeof item === "string" && item.trim() !== ""))) {
    errors.push('projects must be "all" or a list of project folders.');
  }
  const keepDays = record.keepDays ?? DEFAULT_KEEP_DAYS;
  if (typeof keepDays !== "number" || !Number.isInteger(keepDays) || keepDays < 1 || keepDays > MAX_KEEP_DAYS) errors.push(`keepDays must be a whole number from 1 to ${MAX_KEEP_DAYS}.`);
  if (errors.length > 0) return { errors };
  return { settings: { schema: RESEARCH_SETTINGS_SCHEMA, projects: projects as ResearchSettings["projects"], keepDays: keepDays as number }, errors };
}

export function researchSettingsPath(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), RESEARCH_SETTINGS_FILE);
}

/** The machine's research settings. Only the per-machine folder counts: a project cannot switch capture on for itself. */
export async function readResearchSettings(environment: NodeJS.ProcessEnv = process.env): Promise<ResearchSettingsRead> {
  const path = researchSettingsPath(environment);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "off" };
    return { state: "invalid", path, errors: [`It could not be read: ${(error as Error).message}`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: "invalid", path, errors: ["It is not valid JSON."] };
  }
  const { settings, errors } = validateResearchSettings(parsed);
  return settings ? { state: "ok", settings, path } : { state: "invalid", path, errors };
}

export function captureCovers(settings: ResearchSettings, projectRoot: string): boolean {
  if (settings.projects === "all") return true;
  const key = projectKey(projectRoot);
  return settings.projects.some((project) => projectKey(project) === key);
}

/** Where captures are kept: outside every project, in Notched's per-machine folder. */
export function researchStore(environment: NodeJS.ProcessEnv = process.env): string {
  return join(notchedHome(environment), "research", "captures");
}

/** Run IDs are UUIDs; anything else is refused rather than turned into a file name. */
function safeRunId(runId: string): string {
  if (!/^[A-Za-z0-9-]{1,80}$/.test(runId)) throw new Error(`Run ID '${runId}' cannot name a research file.`);
  return runId;
}

function keepUntil(from: Date, keepDays: number): string {
  return new Date(from.getTime() + keepDays * DAY_MS).toISOString();
}

/**
 * At the prompt: keep its text for the run's capture, when this project is captured. Returns whether it was kept.
 * Never throws: research capture must not break the hook.
 */
export async function keepPromptForResearch(projectRoot: string, runId: string, prompt: string, at: Date, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  try {
    const read = await readResearchSettings(environment);
    if (read.state !== "ok" || !captureCovers(read.settings, projectRoot)) return false;
    const dir = researchStore(environment);
    await mkdir(dir, { recursive: true });
    const record = { schema: RESEARCH_PROMPT_SCHEMA, runId, project: projectKey(projectRoot), keptAt: at.toISOString(), keepUntil: keepUntil(at, read.settings.keepDays), prompt };
    await writeFile(join(dir, `${safeRunId(runId)}.prompt.json`), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

export type CaptureInput = Omit<ResearchCapture, "schema" | "project" | "capturedAt" | "keepUntil" | "prompt">;

/**
 * At the stop, after the receipt is written: keep the run's full evidence, when this project is captured. Expired
 * captures are deleted first. Returns the file written, or undefined when capture is off. Never throws.
 */
export async function writeResearchCapture(projectRoot: string, input: CaptureInput, at: Date, environment: NodeJS.ProcessEnv = process.env): Promise<{ path?: string; problem?: string }> {
  try {
    const read = await readResearchSettings(environment);
    if (read.state === "invalid") return { problem: `Research capture is not on: ${read.path} is invalid (${read.errors.join(" ")}).` };
    if (read.state !== "ok" || !captureCovers(read.settings, projectRoot)) return {};
    const dir = researchStore(environment);
    await mkdir(dir, { recursive: true });
    await purgeExpiredResearch(environment, at);
    const prompt = await readKeptPrompt(dir, input.runId);
    const capture: ResearchCapture = {
      schema: RESEARCH_CAPTURE_SCHEMA,
      ...input,
      project: projectKey(projectRoot),
      capturedAt: at.toISOString(),
      keepUntil: keepUntil(at, read.settings.keepDays),
      ...(prompt !== undefined ? { prompt } : {}),
    };
    const path = join(dir, `${safeRunId(input.runId)}.attempt-${input.attempt}.json`);
    await writeFile(path, `${JSON.stringify(capture, null, 2)}\n`, { flag: "wx" });
    return { path };
  } catch (error) {
    return { problem: `The research capture could not be written: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function readKeptPrompt(dir: string, runId: string): Promise<string | undefined> {
  try {
    const record = JSON.parse(await readFile(join(dir, `${safeRunId(runId)}.prompt.json`), "utf8")) as { prompt?: unknown };
    return typeof record.prompt === "string" ? record.prompt : undefined;
  } catch {
    return undefined;
  }
}

export type ListedCapture = { file: string; capture: ResearchCapture } | { file: string; problem: string };

/** Every capture in the store, oldest first. Kept prompts are not listed; they are part of their run's capture. */
export async function listResearchCaptures(environment: NodeJS.ProcessEnv = process.env): Promise<ListedCapture[]> {
  const dir = researchStore(environment);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const listed: ListedCapture[] = [];
  for (const name of names.filter((item) => /\.attempt-\d+\.json$/.test(item)).sort()) {
    const file = join(dir, name);
    try {
      const capture = JSON.parse(await readFile(file, "utf8")) as ResearchCapture;
      if (capture.schema !== RESEARCH_CAPTURE_SCHEMA) listed.push({ file, problem: `Unknown schema '${String(capture.schema)}'.` });
      else listed.push({ file, capture });
    } catch (error) {
      listed.push({ file, problem: `Unreadable: ${(error as Error).message}` });
    }
  }
  return listed.sort((a, b) => ("capture" in a ? a.capture.capturedAt : "").localeCompare("capture" in b ? b.capture.capturedAt : ""));
}

/** Deletes every capture and kept prompt whose `keepUntil` has passed. A file it cannot read is left alone. */
export async function purgeExpiredResearch(environment: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<{ deleted: string[] }> {
  const dir = researchStore(environment);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return { deleted: [] };
  }
  const deleted: string[] = [];
  for (const name of names.filter((item) => item.endsWith(".json"))) {
    const file = join(dir, name);
    try {
      const record = JSON.parse(await readFile(file, "utf8")) as { keepUntil?: unknown };
      if (typeof record.keepUntil !== "string" || Number.isNaN(Date.parse(record.keepUntil))) continue;
      if (Date.parse(record.keepUntil) <= now.getTime()) {
        await rm(file);
        deleted.push(file);
      }
    } catch {
      // Unreadable or racing with another purge: leave it.
    }
  }
  return { deleted };
}
