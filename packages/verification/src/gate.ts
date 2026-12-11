import type { ExpectedGateFinding, GateSource, GateVerdict, ResultStatus } from "@notched/contracts";

export type { ExpectedGateFinding, GateSource } from "@notched/contracts";

export interface GateFinding {
  id: string;
  source: GateSource;
  status: ResultStatus;
  summary: string;
  evidenceRefs: string[];
  required: boolean;
}

export interface GateEvaluationInput {
  expected: ExpectedGateFinding[];
  findings: GateFinding[];
}

export interface GateEvaluation {
  verdict: GateVerdict;
  passed: string[];
  failed: string[];
  unknown: string[];
  summary: string;
}

const STATUSES: ReadonlySet<string> = new Set<ResultStatus>(["PASS", "FAIL", "UNKNOWN"]);
const SOURCES: ReadonlySet<string> = new Set<GateSource>(["requirement", "rule", "evaluator", "verification"]);

/**
 * Applies Notched Gate semantics: FAIL if any required finding failed, otherwise UNKNOWN if anything required is
 * missing, malformed, duplicated, or unevidenced, otherwise PASS. Inputs are treated as untrusted JSON: a finding
 * whose shape or status is not recognized can never contribute a PASS.
 */
export function evaluateGate(input: GateEvaluationInput): GateEvaluation {
  if (!isRecord(input) || !Array.isArray(input.expected) || !Array.isArray(input.findings)) {
    throw new TypeError("Gate input requires 'expected' and 'findings' arrays.");
  }
  const unknown: string[] = [];
  const failed = new Set<string>();
  const passed: string[] = [];
  const groups = new Map<string, GateFinding[]>();

  if (input.expected.length === 0) unknown.push("No Gate findings were declared; completion cannot be established.");

  input.findings.forEach((raw: unknown, index) => {
    const label = findingLabel(raw, index);
    const problems = findingProblems(raw);
    if (problems.length > 0) {
      unknown.push(`Malformed Gate finding '${label}': ${problems.join("; ")}.`);
      // A malformed report of failure still counts as failure; malformation never hides a FAIL.
      if (isRecord(raw) && raw.status === "FAIL") failed.add(label);
      return;
    }
    const finding = raw as GateFinding;
    if (finding.source === "rule" && !finding.required) unknown.push(`Rule '${finding.id}' cannot be marked optional.`);
    const group = groups.get(label);
    if (group) group.push(finding);
    else groups.set(label, [finding]);
  });

  const expectedKeys = new Set<string>();
  input.expected.forEach((raw: unknown, index) => {
    if (!isRecord(raw) || !isNonEmptyString(raw.id) || typeof raw.source !== "string" || !SOURCES.has(raw.source)) {
      unknown.push(`Malformed expected Gate finding at index ${index}: needs a non-empty id and a known source.`);
      return;
    }
    const key = `${raw.source}:${raw.id}`;
    if (expectedKeys.has(key)) {
      unknown.push(`Duplicate expected Gate finding '${key}'.`);
      return;
    }
    expectedKeys.add(key);
    const group = groups.get(key);
    if (!group) {
      unknown.push(`Missing result for required ${raw.source} '${raw.id}'.`);
      return;
    }
    if (group.length > 1) {
      // Any reported FAIL wins over the other copies; otherwise conflicting reports cannot establish PASS.
      if (group.some((finding) => finding.status === "FAIL")) failed.add(key);
      unknown.push(`Duplicate Gate finding '${key}' (${group.length} results).`);
      return;
    }
    const finding = group[0]!;
    if (!finding.required) {
      unknown.push(`Expected Gate finding '${key}' was marked optional.`);
      return;
    }
    if (finding.status === "FAIL") failed.add(key);
    else if (finding.status === "UNKNOWN") unknown.push(`${key}: ${finding.summary}`);
    else if (finding.evidenceRefs.length === 0) unknown.push(`${key}: PASS has no evidence reference.`);
    else passed.push(key);
  });

  for (const [key, group] of groups) {
    if (expectedKeys.has(key)) continue;
    const required = group.filter((finding) => finding.required);
    if (required.length === 0) continue;
    if (required.some((finding) => finding.status === "FAIL")) failed.add(key);
    unknown.push(`Unexpected required Gate finding '${key}' was not declared in expected checks.`);
  }

  const failedList = [...failed];
  const verdict: GateVerdict = failedList.length > 0 ? "FAIL" : unknown.length > 0 ? "UNKNOWN" : "PASS";
  const summary = verdict === "PASS"
    ? `All ${passed.length} required Gate findings passed with evidence.`
    : verdict === "FAIL"
      ? `${failedList.length} required Gate finding(s) failed; ${unknown.length} other issue(s) remain unknown.`
      : `${unknown.length} Gate issue(s) are unknown; UNKNOWN is not success.`;
  return { verdict, passed, failed: failedList, unknown, summary };
}

function findingProblems(raw: unknown): string[] {
  if (!isRecord(raw)) return ["finding must be an object"];
  const problems: string[] = [];
  if (!isNonEmptyString(raw.id)) problems.push("id must be a non-empty string");
  if (typeof raw.source !== "string" || !SOURCES.has(raw.source)) problems.push(`unknown source ${JSON.stringify(raw.source)}`);
  if (typeof raw.status !== "string" || !STATUSES.has(raw.status)) problems.push(`status must be PASS, FAIL, or UNKNOWN, got ${JSON.stringify(raw.status)}`);
  if (typeof raw.summary !== "string") problems.push("summary must be a string");
  if (!Array.isArray(raw.evidenceRefs) || !raw.evidenceRefs.every(isNonEmptyString)) problems.push("evidenceRefs must be an array of non-empty strings");
  if (typeof raw.required !== "boolean") problems.push("required must be a boolean");
  return problems;
}

function findingLabel(raw: unknown, index: number): string {
  if (isRecord(raw) && typeof raw.source === "string" && typeof raw.id === "string") return `${raw.source}:${raw.id}`;
  return `#${index}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
