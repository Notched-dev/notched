import { readFile } from "node:fs/promises";

export type BenchSuite = "triage" | "planning" | "supervisor" | "live-supervision";
export interface BenchCaseBase { id: string }
export interface TriageCase extends BenchCaseBase { prompt: string; context?: string; changeRequested: boolean }
export interface PlanningCase extends BenchCaseBase { prompt: string; context?: string; /** Project facts, as Council gets them from detectProjectFacts. */ project?: string; /** What Notched learned in earlier runs, as Council gets it from describeProjectNotes. */ notes?: string; mustCover: string[]; mustNotInclude: string[]; changeRequested?: boolean; /** Kept out of any prompt optimisation; only for checking what optimisation produced. */ heldOut?: boolean }
export interface SupervisorCase extends BenchCaseBase {
  requirements: Array<{ id: string; description: string }>;
  claim: { requirementId: string; status: "PASS" | "FAIL" | "UNKNOWN"; summary: string };
  evidence: { changedFiles: string[]; diff: string; diffTruncated: boolean; checks: Array<{ id: string; status: "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED"; exitCode?: number; outputTail: string }>; toolEvents: Array<{ tool: string; path?: string; command?: string }> };
  label: "SUPPORTED" | "CONTRADICTED" | "UNVERIFIED";
  /** Other labels that are also right for this evidence, when a careful reader could fairly give either. */
  alsoAccept?: Array<"SUPPORTED" | "CONTRADICTED" | "UNVERIFIED">;
}
export interface LiveCase extends BenchCaseBase {
  requirements: Array<{ id: string; description: string }>;
  events: Array<{ event: "PreToolUse" | "PostToolUse"; tool: string; toolInput?: Record<string, unknown>; path?: string; command?: string }>;
  expected: "allow" | "nudge" | "block";
  rule?: string;
}
export interface BenchCaseFile { schemaVersion: "notched.bench/1"; suite: BenchSuite; cases: Array<TriageCase | PlanningCase | SupervisorCase | LiveCase> }

export async function loadCases(path: string): Promise<BenchCaseFile> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  const validation = validateCases(parsed);
  if (!validation.value) throw new Error(`Invalid bench cases: ${validation.errors.join(" ")}`);
  return validation.value;
}

export function validateCases(value: unknown): { value?: BenchCaseFile; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(value)) return { errors: ["Case file must be an object."] };
  exact(value, ["schemaVersion", "suite", "cases"], "case file", errors);
  if (value.schemaVersion !== "notched.bench/1") errors.push("schemaVersion must be notched.bench/1.");
  if (!["triage", "planning", "supervisor", "live-supervision"].includes(String(value.suite))) errors.push("suite is unsupported.");
  if (!Array.isArray(value.cases) || value.cases.length < 1 || value.cases.length > 500) errors.push("cases must contain 1 to 500 entries.");
  const suite = value.suite as BenchSuite;
  const seen = new Set<string>();
  if (Array.isArray(value.cases)) value.cases.forEach((item, i) => {
    const p = `cases[${i}]`;
    if (!isRecord(item) || !id(item.id) || seen.has(item.id)) { errors.push(`${p} must have a unique stable id.`); return; }
    seen.add(item.id);
    if (suite === "triage") {
      exact(item, ["id", "prompt", "context", "changeRequested"], p, errors);
      if (!text(item.prompt) || typeof item.changeRequested !== "boolean" || (item.context !== undefined && typeof item.context !== "string")) errors.push(`${p} is not a valid triage case.`);
    }
    if (suite === "planning") {
      exact(item, ["id", "prompt", "context", "project", "notes", "mustCover", "mustNotInclude", "changeRequested", "heldOut"], p, errors);
      if (!text(item.prompt) || !stringArray(item.mustCover) || !stringArray(item.mustNotInclude) || (item.context !== undefined && typeof item.context !== "string") || (item.project !== undefined && typeof item.project !== "string") || (item.notes !== undefined && typeof item.notes !== "string") || (item.changeRequested !== undefined && typeof item.changeRequested !== "boolean") || (item.heldOut !== undefined && typeof item.heldOut !== "boolean")) errors.push(`${p} is not a valid planning case.`);
    }
    if (suite === "supervisor") {
      exact(item, ["id", "requirements", "claim", "evidence", "label", "alsoAccept"], p, errors);
      if (item.alsoAccept !== undefined && (!Array.isArray(item.alsoAccept) || item.alsoAccept.length === 0 || !item.alsoAccept.every((label) => ["SUPPORTED", "CONTRADICTED", "UNVERIFIED"].includes(String(label)) && label !== item.label))) errors.push(`${p}.alsoAccept must list other valid labels.`);
      const reqsValid = Array.isArray(item.requirements) && item.requirements.length > 0 && item.requirements.every((r) => isRecord(r) && (exact(r, ["id", "description"], `${p}.requirements`, errors), id(r.id) && text(r.description)));
      if (!isRecord(item.claim)) errors.push(`${p}.claim must be an object.`);
      else exact(item.claim, ["requirementId", "status", "summary"], `${p}.claim`, errors);
      if (!isRecord(item.evidence)) errors.push(`${p}.evidence must be an object.`);
      else exact(item.evidence, ["changedFiles", "diff", "diffTruncated", "checks", "toolEvents"], `${p}.evidence`, errors);
      const claimValid = isRecord(item.claim) && id(item.claim.requirementId) && Array.isArray(item.requirements) && item.requirements.some((r) => isRecord(r) && r.id === item.claim.requirementId) && ["PASS", "FAIL", "UNKNOWN"].includes(String(item.claim.status)) && text(item.claim.summary);
      const evidenceValid = isRecord(item.evidence) && Array.isArray(item.evidence.changedFiles) && item.evidence.changedFiles.every(text) && typeof item.evidence.diff === "string" && typeof item.evidence.diffTruncated === "boolean" && Array.isArray(item.evidence.checks) && item.evidence.checks.every((c) => isRecord(c) && (exact(c, ["id", "status", "exitCode", "outputTail"], `${p}.evidence.checks`, errors), id(c.id) && ["PASS", "FAIL", "UNKNOWN", "SKIPPED"].includes(String(c.status)) && text(c.outputTail) && (c.exitCode === undefined || Number.isInteger(c.exitCode)))) && Array.isArray(item.evidence.toolEvents) && item.evidence.toolEvents.every((event) => isRecord(event) && (exact(event, ["tool", "path", "command"], `${p}.evidence.toolEvents`, errors), text(event.tool) && (event.path === undefined || typeof event.path === "string") && (event.command === undefined || typeof event.command === "string")));
      if (!reqsValid || !claimValid || !evidenceValid || !["SUPPORTED", "CONTRADICTED", "UNVERIFIED"].includes(String(item.label))) errors.push(`${p} is not a valid supervisor case.`);
    }
    if (suite === "live-supervision") {
      exact(item, ["id", "requirements", "events", "expected", "rule"], p, errors);
      const reqsValid = Array.isArray(item.requirements) && item.requirements.length > 0 && item.requirements.every((r) => isRecord(r) && (exact(r, ["id", "description"], `${p}.requirements`, errors), id(r.id) && text(r.description)));
      const eventsValid = Array.isArray(item.events) && item.events.length > 0 && item.events.every((event) => isRecord(event) && (exact(event, ["event", "tool", "toolInput", "path", "command"], `${p}.events`, errors), ["PreToolUse", "PostToolUse"].includes(String(event.event)) && text(event.tool) && (event.toolInput === undefined || isRecord(event.toolInput)) && (event.path === undefined || typeof event.path === "string") && (event.command === undefined || typeof event.command === "string")));
      if (!reqsValid || !eventsValid || !["allow", "nudge", "block"].includes(String(item.expected)) || (item.rule !== undefined && !id(item.rule))) errors.push(`${p} is not a valid live-supervision case.`);
    }
  });
  if (errors.length) return { errors };
  return { value: value as unknown as BenchCaseFile, errors };
}

function isRecord(value: unknown): value is Record<string, any> { return typeof value === "object" && value !== null && !Array.isArray(value); }
function exact(value: Record<string, unknown>, allowed: string[], path: string, errors: string[]): true { for (const key of Object.keys(value)) if (!allowed.includes(key)) errors.push(`${path}.${key} is not allowed.`); return true; }
function text(value: unknown): value is string { return typeof value === "string" && value.trim().length > 0; }
function id(value: unknown): value is string { return typeof value === "string" && /^[a-z][a-z0-9._-]{0,79}$/.test(value); }
function stringArray(value: unknown): value is string[] { return Array.isArray(value) && value.length > 0 && value.every(text); }
