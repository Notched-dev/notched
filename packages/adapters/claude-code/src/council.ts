import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord } from "./hookInput.js";
import { safeFileName } from "./run.js";

/**
 * The per-run Council record: what Council planned for an intercepted prompt and what it cost. It is written by the
 * hook app's Council planner and read by tools such as Desktop. It never contains the prompt text, Profile
 * instructions, or keys. The adapter defines the file format only; it does not depend on `@notched/council`.
 */
export const COUNCIL_RECORD_SCHEMA = "notched.claude-code.council/1";

export interface CouncilRunRecord {
  schema: typeof COUNCIL_RECORD_SCHEMA;
  runId: string;
  /** Council's own status, for example OK, SKIPPED, or UNKNOWN. */
  status: string;
  requirements: Array<{ id: string; description: string; checkMethod: string }>;
  members: Array<{ id: string; personality: string; specialty: string; provider: string; model: string; status: string }>;
  calls: Array<{ memberId: string; attempt: number; providerId: string; configuredModelId: string; answeredModelId: string; inputTokens?: number; outputTokens?: number; costUsd?: number; allowanceShare?: number; durationMs: number }>;
  /** Tokens and money: own-key calls only. `allowanceShare`: what calls on Notched Hosted used of the plan. */
  totals: { inputTokens: number; outputTokens: number; totalTokens: number; costUsd?: number; allowanceShare?: number; durationMs: number };
  reasons: string[];
  /** Council's triage decision (does this prompt request a checkable change?), when triage ran. Recorded as given. */
  triage?: Record<string, unknown>;
  /** Which of Council's requirements were kept or dropped by the grounding check, when it ran. Recorded as given. */
  grounding?: Record<string, unknown>;
  /** With a Profile's own Council: each seat's persona, model kind, provider and model, and whether it fell back. */
  panel?: Record<string, unknown>;
}

export type CouncilRecordRead = { state: "missing" } | { state: "invalid"; errors: string[] } | { state: "ok"; record: CouncilRunRecord };

const MAX_RECORD_BYTES = 512 * 1024;

export function councilRecordPath(stateDir: string, runId: string): string {
  return join(stateDir, "council", `${safeFileName(runId)}.json`);
}

export async function writeCouncilRecord(stateDir: string, record: Omit<CouncilRunRecord, "schema">): Promise<void> {
  const { runId, status, requirements, members, calls, totals, reasons, triage, grounding, panel } = record;
  await mkdir(join(stateDir, "council"), { recursive: true });
  const value: CouncilRunRecord = { schema: COUNCIL_RECORD_SCHEMA, runId, status, requirements, members, calls, totals, reasons, ...(triage ? { triage } : {}), ...(grounding ? { grounding } : {}), ...(panel ? { panel } : {}) };
  await writeFile(councilRecordPath(stateDir, runId), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Reads a run's Council record. A record that does not have the expected shape is reported as invalid, never trusted. */
export async function readCouncilRecord(stateDir: string, runId: string): Promise<CouncilRecordRead> {
  let bytes: Buffer;
  try {
    bytes = await readFile(councilRecordPath(stateDir, runId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
    return { state: "invalid", errors: [`The Council record could not be read: ${error instanceof Error ? error.message : String(error)}`] };
  }
  if (bytes.length > MAX_RECORD_BYTES) return { state: "invalid", errors: [`The Council record is larger than ${MAX_RECORD_BYTES} bytes.`] };
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8").replace(/^﻿/, ""));
  } catch {
    return { state: "invalid", errors: ["The Council record is not valid JSON."] };
  }
  const errors = validateCouncilRecord(value, runId);
  return errors.length > 0 ? { state: "invalid", errors } : { state: "ok", record: value as CouncilRunRecord };
}

function validateCouncilRecord(value: unknown, runId: string): string[] {
  if (!isRecord(value)) return ["The Council record must be a JSON object."];
  const errors: string[] = [];
  const text = (item: unknown) => typeof item === "string";
  const count = (item: unknown) => Number.isSafeInteger(item) && (item as number) >= 0;
  const cost = (item: unknown) => item === undefined || (typeof item === "number" && Number.isFinite(item) && item >= 0);
  const list = (field: string, check: (item: Record<string, unknown>) => boolean) => {
    const items = value[field];
    if (!Array.isArray(items) || !items.every((item) => isRecord(item) && check(item))) errors.push(`${field} has an unexpected shape.`);
  };
  if (value.schema !== COUNCIL_RECORD_SCHEMA) errors.push(`schema must be '${COUNCIL_RECORD_SCHEMA}'.`);
  if (value.runId !== runId) errors.push(`runId must be '${runId}'.`);
  if (!text(value.status)) errors.push("status must be a string.");
  list("requirements", (item) => text(item.id) && text(item.description) && text(item.checkMethod));
  list("members", (item) => ["id", "personality", "specialty", "provider", "model", "status"].every((key) => text(item[key])));
  // A call reports tokens (own key) or a share of the plan's allowance (Notched Hosted), never both or neither.
  const usage = (item: Record<string, unknown>) => item.allowanceShare === undefined
    ? count(item.inputTokens) && count(item.outputTokens)
    : cost(item.allowanceShare) && item.inputTokens === undefined && item.outputTokens === undefined;
  list("calls", (item) => text(item.memberId) && count(item.attempt) && usage(item) && cost(item.costUsd) && count(item.durationMs));
  const totals = value.totals;
  if (!isRecord(totals) || !count(totals.inputTokens) || !count(totals.outputTokens) || !count(totals.totalTokens) || !cost(totals.costUsd) || !cost(totals.allowanceShare) || !count(totals.durationMs)) errors.push("totals has an unexpected shape.");
  if (!Array.isArray(value.reasons) || !value.reasons.every(text)) errors.push("reasons must be a list of strings.");
  if (value.triage !== undefined && !isRecord(value.triage)) errors.push("triage must be an object when present.");
  if (value.grounding !== undefined && !isRecord(value.grounding)) errors.push("grounding must be an object when present.");
  if (value.panel !== undefined && !isRecord(value.panel)) errors.push("panel must be an object when present.");
  return errors;
}
