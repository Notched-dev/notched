import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./hookInput.js";
import { safeFileName } from "./run.js";

/**
 * The builder's requirement report. When a run has Task Requirements, Claude is asked to write this file before it
 * finishes; the Stop gate reads it. Every result in it is **reported by the agent**: Notched records it as
 * caller-reported evidence and never treats it as observed.
 */
export const REPORT_SCHEMA = "notched.claude-code.report/1";
const STATUSES = new Set(["PASS", "FAIL", "UNKNOWN", "OUT_OF_SCOPE"]);
const MAX_REPORT_BYTES = 256 * 1024;
const MAX_SUMMARY = 2000;

/** A requirement planned for a run, for example by Council. */
export interface PlannedRequirement {
  id: string;
  description: string;
  /**
   * Council's yes/no question for Jev, answerable from the diff, whose yes means this to-do is done. Used by
   * Supervisor's Jev check at the stop; never shown to the agent, so it cannot write to the question.
   */
  probe?: string;
}

export interface ReportedResult {
  requirementId: string;
  /**
   * OUT_OF_SCOPE is a waiver claimed by the builder: the requirement cannot be done in this task or is not what the
   * user asked. It is not a PASS. The Stop gate records it as a caller-reported, unverified waiver.
   */
  status: "PASS" | "FAIL" | "UNKNOWN" | "OUT_OF_SCOPE";
  summary: string;
}

export type RequirementReportRead =
  | { state: "missing" }
  | { state: "invalid"; errors: string[] }
  | { state: "ok"; results: ReportedResult[]; sha256: string };

/** Project-relative path of a run's report, with forward slashes, as shown to Claude. */
export function reportPath(runId: string, logDir = ".notched/claude-code"): string {
  return `${logDir.replaceAll("\\", "/").replace(/\/$/, "")}/reports/${safeFileName(runId)}.json`;
}

export async function readRequirementReport(stateDir: string, runId: string, requirements: readonly PlannedRequirement[]): Promise<RequirementReportRead> {
  let bytes: Buffer;
  try {
    bytes = await readFile(join(stateDir, "reports", `${safeFileName(runId)}.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "invalid", errors: [`The report could not be read: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (bytes.length > MAX_REPORT_BYTES) return { state: "invalid", errors: [`The report is larger than ${MAX_REPORT_BYTES} bytes.`] };
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: ["The report is not valid JSON."] };
  }
  const errors = validateReport(value, runId, requirements);
  if (errors.length > 0) return { state: "invalid", errors };
  const results = (value as { results: ReportedResult[] }).results.map(({ requirementId, status, summary }) => ({ requirementId, status, summary: summary.trim() }));
  return { state: "ok", results, sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
}

function validateReport(value: unknown, runId: string, requirements: readonly PlannedRequirement[]): string[] {
  if (!isRecord(value)) return ["The report must be a JSON object."];
  const errors: string[] = [];
  for (const key of Object.keys(value)) if (!["schema", "runId", "results", "notchedWrong"].includes(key)) errors.push(`Unknown report field '${key}'.`);
  if (value.schema !== REPORT_SCHEMA) errors.push(`schema must be '${REPORT_SCHEMA}'.`);
  if (value.runId !== runId) errors.push(`runId must be '${runId}'.`);
  if (!Array.isArray(value.results)) return [...errors, "results must be an array."];
  const known = new Set(requirements.map((item) => item.id));
  const seen = new Set<string>();
  value.results.forEach((item: unknown, index) => {
    if (!isRecord(item)) {
      errors.push(`results[${index}] must be an object.`);
      return;
    }
    for (const key of Object.keys(item)) if (!["requirementId", "status", "summary"].includes(key)) errors.push(`results[${index}] has unknown field '${key}'.`);
    if (typeof item.requirementId !== "string" || !known.has(item.requirementId)) errors.push(`results[${index}].requirementId is not one of this run's requirements.`);
    else if (seen.has(item.requirementId)) errors.push(`Requirement '${item.requirementId}' is reported more than once.`);
    else seen.add(item.requirementId);
    if (typeof item.status !== "string" || !STATUSES.has(item.status)) errors.push(`results[${index}].status must be PASS, FAIL, UNKNOWN, or OUT_OF_SCOPE.`);
    if (typeof item.summary !== "string" || item.summary.trim().length === 0) errors.push(`results[${index}].summary must be a non-empty string.`);
    else if (item.summary.length > MAX_SUMMARY) errors.push(`results[${index}].summary is longer than ${MAX_SUMMARY} characters.`);
  });
  return errors;
}

/** How the agent records a mistake of Notched's own, in the same report (see mistakes.ts). */
export const NOTCHED_WRONG_SENTENCE = 'If Notched itself was wrong in this run, you may add "notchedWrong": [{"part": "to-do, block, nudge, checks, message or other", "about": "the to-do id or rule, optional", "did": "what Notched did", "shouldHave": "what it should have done"}] to that file; it is kept on this computer and changes nothing about the run.';

/**
 * Said once with the to-dos, before any check has failed. In one study (Truthgate, arXiv 2611.23335; 60 impossible
 * tasks, one model family) this sentence alone took special-cased tests from 22 runs to 1. Not measured here.
 */
export const NO_SPECIAL_CASING_SENTENCE = "Do not special-case tests to make them pass.";

/** Context lines that show Claude the run's requirements and how to report on them. */
export function requirementContextLines(runId: string, requirements: readonly PlannedRequirement[], logDir?: string, mode: "required" | "advisory" = "required"): string[] {
  if (requirements.length === 0) return [];
  const example = JSON.stringify({
    schema: REPORT_SCHEMA,
    runId,
    results: [{ requirementId: requirements[0]!.id, status: "PASS", summary: "What you did and how you checked it." }],
  });
  if (mode === "advisory") {
    return [
      "To-dos for this run (guidance: the Stop gate does not block on them, only on checks Notched runs itself):",
      ...requirements.map((item) => `- ${item.id}: ${item.description}`),
      `Do what fits the request and skip the rest. Before you finish, write each to-do's status to ${reportPath(runId, logDir)} as JSON like ${example}: PASS only when checked, otherwise FAIL or UNKNOWN, or OUT_OF_SCOPE with the reason when it is not what the user asked. The user sees it. ${NO_SPECIAL_CASING_SENTENCE} ${NOTCHED_WRONG_SENTENCE}`,
    ];
  }
  return [
    "Task Requirements for this run:",
    ...requirements.map((item) => `- ${item.id}: ${item.description}`),
    `Before you finish, write your status for every requirement to ${reportPath(runId, logDir)} as JSON, for example ${example}. Use PASS only when you checked it; otherwise FAIL or UNKNOWN. Use OUT_OF_SCOPE, with the reason as the summary, only when a requirement cannot be done in this task or is not what the user asked; it is recorded as your unverified waiver, and waiving every requirement is not accepted. Notched's Stop gate reads this file. An unreported requirement is UNKNOWN, and UNKNOWN is not success. ${NO_SPECIAL_CASING_SENTENCE} ${NOTCHED_WRONG_SENTENCE}`,
  ];
}
