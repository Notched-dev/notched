// Read-only view of Supervisor's final review records (`.notched/claude-code/supervisor/<run>.attempt-<n>.json`).
//
// The review is a model judgment over the evidence Notched sent it. This module only parses and validates the record;
// it never treats a finding as proof and never changes a Gate verdict.
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export const FINAL_REVIEW_SCHEMA = "notched.claude-code.final-review/1";
export const FINAL_REVIEW_EVALUATORS = { contradictions: "supervisor-contradictions", verification: "supervisor-verification" } as const;
const MAX_RECORD_BYTES = 512 * 1024;
const MAX_ATTEMPTS = 100;
const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const FILE_ATTEMPT = /\.attempt-(\d+)\.json$/;
const REVIEW_STATUS = new Set(["OK", "SKIPPED", "UNKNOWN"]);
const BLOCK_ON = new Set(["contradicted", "unverified"]);
const CLAIM_STATUS = new Set(["PASS", "FAIL", "UNKNOWN"]);
const FINDING_STATUS = new Set(["SUPPORTED", "CONTRADICTED", "UNVERIFIED", "NOT_REVIEWED"]);

export interface FinalReviewFindingView {
  requirementId: string;
  claimStatus: "PASS" | "FAIL" | "UNKNOWN" | null;
  status: "SUPPORTED" | "CONTRADICTED" | "UNVERIFIED" | "NOT_REVIEWED";
  reason: string;
  evidenceRefs: string[];
}

export interface FinalReviewCallView {
  attempt: number;
  providerId: string;
  configuredModelId: string;
  answeredModelId: string;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  durationMs: number;
}

export interface FinalReviewAttemptView {
  /** Project-relative path of the record, when known; the raw file name otherwise. */
  file: string;
  attempt: number;
  status: "OK" | "SKIPPED" | "UNKNOWN";
  blockOn: "contradicted" | "unverified";
  findings: FinalReviewFindingView[];
  calls: FinalReviewCallView[];
  totals: { inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number | null; durationMs: number };
  evidenceTruncated: boolean;
  reasons: string[];
}

export interface FinalReviewRead {
  state: "missing" | "ok";
  attempts: FinalReviewAttemptView[];
  /** Records that failed validation; nothing from them is shown as a finding. */
  invalid: Array<{ file: string; errors: string[] }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isText(value: unknown, max = 2_000): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function parseAttempt(value: unknown, expectedAttempt: number, runId: string): { attempt: FinalReviewAttemptView | null; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(value)) return { attempt: null, errors: ["The review record must be a JSON object."] };
  if (value["schema"] !== FINAL_REVIEW_SCHEMA) errors.push(`schema must be '${FINAL_REVIEW_SCHEMA}'.`);
  if (value["runId"] !== runId) errors.push("runId does not match the run this record belongs to.");
  if (value["attempt"] !== expectedAttempt) errors.push("attempt does not match the file name.");
  if (typeof value["status"] !== "string" || !REVIEW_STATUS.has(value["status"])) errors.push("status must be OK, SKIPPED, or UNKNOWN.");
  if (typeof value["blockOn"] !== "string" || !BLOCK_ON.has(value["blockOn"])) errors.push("blockOn must be 'contradicted' or 'unverified'.");
  if (typeof value["evidenceTruncated"] !== "boolean") errors.push("evidenceTruncated must be a boolean.");
  if (!Array.isArray(value["reasons"]) || !value["reasons"].every((reason) => typeof reason === "string")) errors.push("reasons must be a list of strings.");

  const findings: FinalReviewFindingView[] = [];
  if (!Array.isArray(value["findings"])) errors.push("findings must be a list.");
  else {
    value["findings"].forEach((raw, index) => {
      if (!isRecord(raw)) {
        errors.push(`findings[${index}] must be an object.`);
        return;
      }
      if (!isText(raw["requirementId"], 200)) errors.push(`findings[${index}].requirementId must be a non-empty string.`);
      const claimStatus = raw["claimStatus"];
      if (claimStatus !== null && (typeof claimStatus !== "string" || !CLAIM_STATUS.has(claimStatus))) errors.push(`findings[${index}].claimStatus must be PASS, FAIL, UNKNOWN, or null.`);
      if (typeof raw["status"] !== "string" || !FINDING_STATUS.has(raw["status"])) errors.push(`findings[${index}].status must be SUPPORTED, CONTRADICTED, UNVERIFIED, or NOT_REVIEWED.`);
      if (typeof raw["reason"] !== "string") errors.push(`findings[${index}].reason must be a string.`);
      if (!Array.isArray(raw["evidenceRefs"]) || !raw["evidenceRefs"].every((ref) => typeof ref === "string")) errors.push(`findings[${index}].evidenceRefs must be a list of strings.`);
      if (typeof raw["requirementId"] === "string" && typeof raw["status"] === "string" && typeof raw["reason"] === "string" && Array.isArray(raw["evidenceRefs"])) {
        findings.push({
          requirementId: raw["requirementId"],
          claimStatus: claimStatus === null ? null : (claimStatus as FinalReviewFindingView["claimStatus"]),
          status: raw["status"] as FinalReviewFindingView["status"],
          reason: raw["reason"],
          evidenceRefs: raw["evidenceRefs"].filter((ref): ref is string => typeof ref === "string"),
        });
      }
    });
  }

  const calls: FinalReviewCallView[] = [];
  if (!Array.isArray(value["calls"])) errors.push("calls must be a list.");
  else {
    value["calls"].forEach((raw, index) => {
      if (!isRecord(raw)) {
        errors.push(`calls[${index}] must be an object.`);
        return;
      }
      if (!isCount(raw["attempt"])) errors.push(`calls[${index}].attempt must be a non-negative integer.`);
      for (const key of ["providerId", "configuredModelId", "answeredModelId"]) if (!isText(raw[key], 200)) errors.push(`calls[${index}].${key} must be a non-empty string.`);
      for (const key of ["inputTokens", "outputTokens", "durationMs"]) if (!isCount(raw[key])) errors.push(`calls[${index}].${key} must be a non-negative integer.`);
      if (raw["costUsd"] !== undefined && (typeof raw["costUsd"] !== "number" || !Number.isFinite(raw["costUsd"]) || raw["costUsd"] < 0)) errors.push(`calls[${index}].costUsd must be a non-negative number when present.`);
      const valid = ["providerId", "configuredModelId", "answeredModelId"].every((key) => isText(raw[key], 200)) && ["inputTokens", "outputTokens", "durationMs"].every((key) => isCount(raw[key])) && isCount(raw["attempt"]);
      if (valid) {
        calls.push({
          attempt: raw["attempt"] as number,
          providerId: raw["providerId"] as string,
          configuredModelId: raw["configuredModelId"] as string,
          answeredModelId: raw["answeredModelId"] as string,
          inputTokens: raw["inputTokens"] as number,
          outputTokens: raw["outputTokens"] as number,
          costUsd: typeof raw["costUsd"] === "number" ? raw["costUsd"] : null,
          durationMs: raw["durationMs"] as number,
        });
      }
    });
  }

  const totalsRaw = value["totals"];
  const totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: null as number | null, durationMs: 0 };
  if (!isRecord(totalsRaw)) errors.push("totals must be an object.");
  else {
    for (const key of ["inputTokens", "outputTokens", "totalTokens", "durationMs"]) if (!isCount(totalsRaw[key])) errors.push(`totals.${key} must be a non-negative integer.`);
    if (totalsRaw["costUsd"] !== undefined && (typeof totalsRaw["costUsd"] !== "number" || !Number.isFinite(totalsRaw["costUsd"]) || totalsRaw["costUsd"] < 0)) errors.push("totals.costUsd must be a non-negative number when present.");
    totals.inputTokens = isCount(totalsRaw["inputTokens"]) ? (totalsRaw["inputTokens"] as number) : 0;
    totals.outputTokens = isCount(totalsRaw["outputTokens"]) ? (totalsRaw["outputTokens"] as number) : 0;
    totals.totalTokens = isCount(totalsRaw["totalTokens"]) ? (totalsRaw["totalTokens"] as number) : 0;
    totals.costUsd = typeof totalsRaw["costUsd"] === "number" ? totalsRaw["costUsd"] : null;
    totals.durationMs = isCount(totalsRaw["durationMs"]) ? (totalsRaw["durationMs"] as number) : 0;
  }

  return {
    attempt: {
      file: "",
      attempt: expectedAttempt,
      status: (typeof value["status"] === "string" && REVIEW_STATUS.has(value["status"]) ? value["status"] : "UNKNOWN") as FinalReviewAttemptView["status"],
      blockOn: (typeof value["blockOn"] === "string" && BLOCK_ON.has(value["blockOn"]) ? value["blockOn"] : "contradicted") as FinalReviewAttemptView["blockOn"],
      findings,
      calls,
      totals,
      evidenceTruncated: value["evidenceTruncated"] === true,
      reasons: Array.isArray(value["reasons"]) ? value["reasons"].filter((reason): reason is string => typeof reason === "string") : [],
    },
    errors,
  };
}

/**
 * Reads every review attempt for one run. Records that fail validation are listed separately and none of their
 * findings are returned; a record that did not review anything still returns its status and reasons.
 */
export async function readFinalReviews(stateDir: string, runId: string): Promise<FinalReviewRead> {
  if (!RUN_ID.test(runId)) return { state: "missing", attempts: [], invalid: [] };
  const dir = join(stateDir, "supervisor");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => name.startsWith(`${runId}.attempt-`) && name.endsWith(".json")).sort();
  } catch {
    return { state: "missing", attempts: [], invalid: [] };
  }
  const attempts: FinalReviewAttemptView[] = [];
  const invalid: Array<{ file: string; errors: string[] }> = [];
  for (const name of names.slice(0, MAX_ATTEMPTS)) {
    const match = FILE_ATTEMPT.exec(name);
    const attemptNumber = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(attemptNumber) || attemptNumber < 1) {
      invalid.push({ file: name, errors: ["The file name does not name a review attempt."] });
      continue;
    }
    let text: string;
    try {
      const info = await readFile(join(dir, name), "utf8");
      text = info;
    } catch {
      invalid.push({ file: name, errors: ["The review record could not be read."] });
      continue;
    }
    if (Buffer.byteLength(text, "utf8") > MAX_RECORD_BYTES) {
      invalid.push({ file: name, errors: [`The review record is larger than ${MAX_RECORD_BYTES} bytes.`] });
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
    } catch {
      invalid.push({ file: name, errors: ["The review record is not valid JSON."] });
      continue;
    }
    const parsed = parseAttempt(value, attemptNumber, runId);
    if (parsed.errors.length > 0 || parsed.attempt === null) {
      invalid.push({ file: name, errors: parsed.errors.length > 0 ? parsed.errors : ["The review record could not be validated."] });
      continue;
    }
    attempts.push({ ...parsed.attempt, file: name });
  }
  attempts.sort((left, right) => left.attempt - right.attempt);
  return { state: attempts.length > 0 ? "ok" : "missing", attempts, invalid };
}
