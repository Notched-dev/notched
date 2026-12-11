// The model calls a run made, as receipt 2.0 steps: Council's triage, members and grounding at the prompt, Supervisor's
// looks at flagged tool calls, and at the stop the final review and a Profile's evaluators. Each call names the
// provider, the model that answered, its tokens and duration, and who paid.
//
// Who paid: a call with the user's own key is `own-key`, with the cost when the provider reported one (some, such as
// Jev, do not). A call on Notched Hosted is a `plan` call: a share of the plan's allowance, never tokens or money. A
// step whose calls all went to Hosted is a `hosted` step; any other step is `local` (in a step that used both, each
// call still says who paid), and the writer makes a run that has both kinds of step `mixed`.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readCouncilRecord, safeFileName, type InterceptedRun } from "@notched/adapter-claude-code";
import type { ModelCallV2, ReceiptV2 } from "@notched/receipts";

export type ModelStep = ReceiptV2["steps"][number];

export interface ModelCallUsage {
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
  /** Notched Hosted only: the call's share of the plan's period allowance. */
  allowanceShare?: number;
  durationMs?: number;
}

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const money = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** One call made with the user's own key. Fields the provider did not report are left out, never guessed. */
export function ownKeyCall(usage: ModelCallUsage): ModelCallV2 {
  return {
    provider: usage.provider,
    model: usage.model,
    ...(count(usage.inputTokens) ? { inputTokens: usage.inputTokens } : {}),
    ...(count(usage.outputTokens) ? { outputTokens: usage.outputTokens } : {}),
    ...(count(usage.durationMs) ? { durationMs: usage.durationMs } : {}),
    billing: { kind: "own-key", ...(money(usage.costUsd) ? { costUsd: usage.costUsd } : {}) },
  };
}

/** One call on Notched Hosted: who paid is the plan, with the call's share of its allowance when reported. */
export function planCall(usage: ModelCallUsage): ModelCallV2 {
  return {
    provider: usage.provider,
    model: usage.model,
    ...(count(usage.durationMs) ? { durationMs: usage.durationMs } : {}),
    billing: { kind: "plan", ...(money(usage.allowanceShare) ? { allowanceShare: usage.allowanceShare } : {}) },
  };
}

const onPlan = (usage: ModelCallUsage) => usage.provider === "hosted";

/** A model step: `hosted` when every call went to Notched Hosted, else `local`. Each call says who paid. */
export function localStep(id: string, kind: string, startedAt: string, completedAt: string, status: ModelStep["status"], calls: ModelCallUsage[]): ModelStep {
  const executor = calls.length > 0 && calls.every(onPlan) ? "hosted" : "local";
  return { id, kind, executor, startedAt, completedAt, status, ...(calls.length > 0 ? { calls: calls.map((call) => (onPlan(call) ? planCall(call) : ownKeyCall(call))) } : {}) };
}

const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

/**
 * Council's steps, from the run's Council record. They ran when the prompt was submitted, which is the run's start;
 * the record keeps each part's measured duration but not its clock time, so each step starts where the previous one
 * ended. A missing or unreadable record gives no steps.
 */
export async function councilSteps(stateDir: string, run: Pick<InterceptedRun, "runId" | "startedAt">): Promise<ModelStep[]> {
  return councilRecordSteps(stateDir, run.runId, run.startedAt, "");
}

/**
 * Council's calls for messages the user sent while the agent was working (each planned into the same run, its record
 * kept as `<runId>.message-N`). Like Supervisor's looks, each is in the first receipt after the message: only messages
 * after `after` and up to `until`. Step ids end in `-message-N`.
 */
export async function messageCouncilSteps(stateDir: string, run: Pick<InterceptedRun, "runId" | "messages">, until: string, after?: string): Promise<ModelStep[]> {
  const steps: ModelStep[] = [];
  for (const [index, message] of (run.messages ?? []).entries()) {
    if (Date.parse(message.at) > Date.parse(until) || (after && Date.parse(message.at) <= Date.parse(after))) continue;
    steps.push(...(await councilRecordSteps(stateDir, messageCouncilRecordId(run.runId, index + 1), message.at, `-message-${index + 1}`)));
  }
  return steps;
}

/** The Council record id for the run's Nth added message (1-based). */
export function messageCouncilRecordId(runId: string, message: number): string {
  return `${runId}.message-${message}`;
}

async function councilRecordSteps(stateDir: string, recordId: string, startedAt: string, suffix: string): Promise<ModelStep[]> {
  const read = await readCouncilRecord(stateDir, recordId).catch(() => undefined);
  if (read?.state !== "ok") return [];
  const record = read.record;
  const steps: ModelStep[] = [];
  let at = startedAt;
  const next = (durationMs: unknown) => {
    const startedAt = at;
    at = plus(at, count(durationMs) ? durationMs : 0);
    return [startedAt, at] as const;
  };

  const triage = record.triage;
  if (triage && text(triage.providerId)) {
    const [startedAt, completedAt] = next(triage.durationMs);
    const model = text(triage.answeredModelId) ? triage.answeredModelId : text(triage.configuredModelId) ? triage.configuredModelId : "unknown";
    steps.push(localStep(`council-triage${suffix}`, "triage", startedAt, completedAt, triage.status === "FAILED" ? "UNKNOWN" : "PASS", [{
      provider: triage.providerId,
      model,
      inputTokens: triage.inputTokens as number,
      outputTokens: triage.outputTokens as number,
      durationMs: triage.durationMs as number,
      ...(triage.costStatus !== "NOT_REPORTED" && money(triage.costUsd) ? { costUsd: triage.costUsd } : {}),
      ...(money(triage.allowanceShare) ? { allowanceShare: triage.allowanceShare } : {}),
    }]));
  }

  if (record.calls.length > 0) {
    const [startedAt, completedAt] = next(record.totals.durationMs);
    steps.push(localStep(`council${suffix}`, "council", startedAt, completedAt, record.status === "OK" ? "PASS" : "UNKNOWN", record.calls.map((call) => ({
      provider: call.providerId,
      model: call.answeredModelId || call.configuredModelId,
      ...(call.inputTokens !== undefined ? { inputTokens: call.inputTokens } : {}),
      ...(call.outputTokens !== undefined ? { outputTokens: call.outputTokens } : {}),
      durationMs: call.durationMs,
      ...(call.costUsd !== undefined ? { costUsd: call.costUsd } : {}),
      ...(call.allowanceShare !== undefined ? { allowanceShare: call.allowanceShare } : {}),
    }))));
  }

  const grounding = record.grounding;
  if (grounding && text(grounding.providerId)) {
    const [startedAt, completedAt] = next(grounding.durationMs);
    const model = text(grounding.answeredModelId) ? grounding.answeredModelId : text(grounding.configuredModelId) ? grounding.configuredModelId : "unknown";
    steps.push(localStep(`council-grounding${suffix}`, "grounding", startedAt, completedAt, grounding.status === "OK" ? "PASS" : "UNKNOWN", [{
      provider: grounding.providerId,
      model,
      inputTokens: grounding.inputTokens as number,
      outputTokens: grounding.outputTokens as number,
      durationMs: grounding.durationMs as number,
      ...(money(grounding.costUsd) ? { costUsd: grounding.costUsd } : {}),
      ...(money(grounding.allowanceShare) ? { allowanceShare: grounding.allowanceShare } : {}),
    }]));
  }
  return steps;
}

/**
 * Supervisor's looks at flagged tool calls (a Profile's supervisor-model block), from the run's log. Only looks after
 * `after` (the previous stop attempt's end) and up to `until`, so each look is in one receipt only. A look that failed
 * is a step with status UNKNOWN; it has a call only when the model answered.
 */
export async function supervisorLookSteps(stateDir: string, runId: string, until: string, after?: string): Promise<ModelStep[]> {
  let lines: string[];
  try {
    lines = (await readFile(join(stateDir, "supervisor-model", `${safeFileName(runId)}.jsonl`), "utf8")).split("\n");
  } catch {
    return [];
  }
  const steps: ModelStep[] = [];
  for (const line of lines) {
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!text(entry.at) || Number.isNaN(Date.parse(entry.at))) continue;
    if (Date.parse(entry.at) > Date.parse(until) || (after && Date.parse(entry.at) <= Date.parse(after))) continue;
    const durationMs = count(entry.durationMs) ? entry.durationMs : 0;
    const usage = (entry.usage ?? {}) as Record<string, unknown>;
    const answered = entry.ok === true && text(entry.provider) && text(entry.model);
    steps.push(localStep(`supervisor-look-${steps.length + 1}`, "supervisor-look", plus(entry.at, -durationMs), entry.at, answered ? "PASS" : "UNKNOWN", answered ? [{
      provider: entry.provider as string,
      model: entry.model as string,
      inputTokens: usage.inputTokens as number,
      outputTokens: usage.outputTokens as number,
      durationMs,
      ...(money(usage.costUsd) ? { costUsd: usage.costUsd } : {}),
      ...(money(usage.allowanceShare) ? { allowanceShare: usage.allowanceShare } : {}),
    }] : []));
  }
  return steps;
}
