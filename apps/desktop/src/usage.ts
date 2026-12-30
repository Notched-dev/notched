// Read-only usage and outcomes for this project's Claude Code runs: what Notched's model calls cost and what they
// achieved. Every number is aggregated from validated per-run records; invalid or unreadable records are counted
// separately and never mixed into totals. Money follows whose key paid, per call.
import { readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { councilRecordPath, reportPath, RUN_SCHEMA, type CouncilRunRecord } from "@notched/adapter-claude-code";
import { readRunDetail, resolveReceiptFile, resolveStateDir, type RunDetailView } from "./runDetail.js";
import { editionForSelection, listedLibrary } from "./library.js";
import { feedbackSummary, readFeedback, type FeedbackAnswerView, type FeedbackKind } from "./feedback.js";
import type { FinalReviewAttemptView } from "./finalReview.js";
import { readProfileModelCalls } from "./profileModelCalls.js";

export type UsagePeriod = "today" | "7d" | "all";
export const USAGE_PERIODS: readonly UsagePeriod[] = ["today", "7d", "all"];

export type BillingKind = "user-paid" | "hosted" | "unknown";

export interface ProviderUsageRow {
  key: string;
  provider: string;
  model: string | null;
  calls: number;
  triageCalls: number;
  councilCalls: number;
  reviewCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reportedCostUsd: number | null;
  callsWithReportedCost: number;
  callsWithoutReportedCost: number;
  runIds: string[];
}

export interface TimelineBucketView {
  key: string;
  label: string;
  calls: number;
  tokens: number;
  reportedCostUsd: number | null;
  unreportedCalls: number;
  hostedCalls: number;
  unknownBillingCalls: number;
  runIds: string[];
}

export interface ReviewUsageView {
  attempts: number;
  runs: number;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  callsWithReportedCost: number;
  callsWithoutReportedCost: number;
  reportedCostUsd: number | null;
  runIds: string[];
}

export interface FeedbackUsageView {
  answered: number;
  wrong: number;
  byKind: Array<{ kind: FeedbackKind; answered: number; wrong: number }>;
}

export interface RunSummaryView {
  runId: string;
  startedAt: string;
  endedAt: string | null;
  status: string;
  endReason: string | null;
  durationMs: number;
  gateVerdict: string | null;
  blocks: number | null;
  councilStatus: string;
  planned: number;
  reported: { PASS: number; FAIL: number; UNKNOWN: number; OUT_OF_SCOPE: number };
  waivers: number;
  passWithWaivers: boolean;
  costUsd: number | null;
  costReported: boolean;
  receiptPath: string | null;
  receiptValid: boolean | null;
  planProblem: string | null;
  promptLength: number;
  /** The edition this run followed, mapped through the library. Null when the run had no project choice. */
  edition: { editionId: string; editionName: string; found: boolean } | null;
  /** Why the run could not follow the project's choice; the run then ran checks only. */
  setupProblem: string | null;
  /** True when the run's to-dos were guidance: the Gate ignores them. */
  advisory: boolean;
  /** Gate attempts in a row with the same result; the stuck guard releases the agent at 3. */
  gateRepeats: number | null;
}

export interface UsageReport {
  available: boolean;
  reason?: string;
  generatedAt: string;
  period: UsagePeriod;
  periodLabel: string;
  windowStart: string | null;
  windowEnd: string;
  stateLocation: string;
  totals: { runs: number; runsInPeriod: number; firstRunAt: string | null; lastRunAt: string | null };
  money: {
    userPaid: {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      reportedCostUsd: number | null;
      callsWithReportedCost: number;
      callsWithoutReportedCost: number;
    };
    hosted: { calls: number; withPlanShare: number; withoutPlanShare: number; planShares: number[]; callList: HostedCallView[] };
    unknownBilling: { calls: number; callList: UnknownBillingCallView[] };
    runsWithIncompleteCost: number;
    shareOfRunsWithIncompleteCost: number;
    byProvider: ProviderUsageRow[];
    byModel: ProviderUsageRow[];
  };
  planning: {
    byStatus: Array<{ status: string; runs: number; runIds: string[] }>;
    triage: Array<{
      status: string;
      runs: number;
      probabilities: number[];
      thresholds: number[];
      providers: string[];
      models: string[];
      totalTokens: number | null;
      costReportedRuns: number;
      costNotReportedRuns: number;
      runIds: string[];
    }>;
    triageSkippedCouncil: number;
    triageRuns: number;
    triageShare: number;
    runsWithoutTriage: number;
    skipReasons: Array<{ reason: string; count: number; runIds: string[] }>;
  };
  gate: {
    byVerdict: Array<{ verdict: string; runs: number; runIds: string[] }>;
    blocks: { total: number; runsWithBlocks: number; maxBlocks: number; histogram: Array<{ blocks: number; runs: number }> };
    gateFailed: { runs: number; runIds: string[] };
    failingChecks: Array<{ checkId: string; failures: number; runs: number; runIds: string[] }>;
    receiptsWithoutVerification: number;
    invalidReceipts: Array<{ runId: string; file: string; reason: string }>;
  };
  requirements: {
    plannedTotal: number;
    runsWithRequirements: number;
    reported: { PASS: number; FAIL: number; UNKNOWN: number; OUT_OF_SCOPE: number };
    notReported: number;
    waivers: { total: number; runs: number; runIds: string[] };
    passWithWaivers: { runs: number; runIds: string[] };
    perRun: Array<{
      runId: string;
      planned: number;
      reportState: string;
      results: { PASS: number; FAIL: number; UNKNOWN: number; OUT_OF_SCOPE: number };
      waivers: number;
      gateVerdict: string | null;
      passWithWaivers: boolean;
    }>;
  };
  timeline: TimelineBucketView[];
  reviews: ReviewUsageView;
  feedback: FeedbackUsageView;
  invalid: {
    runs: Array<{ file: string; error: string }>;
    council: Array<{ runId: string; errors: string[] }>;
    reports: Array<{ runId: string; errors: string[] }>;
    feedback: Array<{ file: string; line: number; error: string }>;
  };
  notes: string[];
}

export interface HostedCallView {
  runId: string;
  memberId: string;
  role: "triage" | "council" | "review";
  providerId: string;
  modelId: string;
  planShare: number | null;
}

export interface UnknownBillingCallView {
  runId: string;
  memberId: string;
  role: "triage" | "council";
  providerId: string;
  modelId: string;
  billing: string;
}

interface Bucket {
  calls: number;
  triageCalls: number;
  councilCalls: number;
  reviewCalls: number;
  inputTokens: number;
  outputTokens: number;
  reportedCost: number;
  callsWithCost: number;
  callsWithoutCost: number;
  runIds: Set<string>;
}

function newBucket(): Bucket {
  return { calls: 0, triageCalls: 0, councilCalls: 0, reviewCalls: 0, inputTokens: 0, outputTokens: 0, reportedCost: 0, callsWithCost: 0, callsWithoutCost: 0, runIds: new Set() };
}

function addCall(bucket: Bucket, call: { role: "triage" | "council" | "review"; inputTokens: number; outputTokens: number; costUsd: number | undefined; runId: string }): void {
  bucket.calls += 1;
  if (call.role === "triage") bucket.triageCalls += 1;
  else if (call.role === "review") bucket.reviewCalls += 1;
  else bucket.councilCalls += 1;
  bucket.inputTokens += call.inputTokens;
  bucket.outputTokens += call.outputTokens;
  bucket.runIds.add(call.runId);
  if (call.costUsd === undefined) bucket.callsWithoutCost += 1;
  else {
    bucket.callsWithCost += 1;
    bucket.reportedCost += call.costUsd;
  }
}

function bucketRow(key: string, provider: string, model: string | null, bucket: Bucket): ProviderUsageRow {
  return {
    key,
    provider,
    model,
    calls: bucket.calls,
    triageCalls: bucket.triageCalls,
    councilCalls: bucket.councilCalls,
    reviewCalls: bucket.reviewCalls,
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    totalTokens: bucket.inputTokens + bucket.outputTokens,
    reportedCostUsd: bucket.callsWithCost > 0 ? roundCost(bucket.reportedCost) : null,
    callsWithReportedCost: bucket.callsWithCost,
    callsWithoutReportedCost: bucket.callsWithoutCost,
    runIds: [...bucket.runIds].sort(),
  };
}

function roundCost(value: number): number {
  return Math.round(value * 1e12) / 1e12;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isoOrNull(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

/**
 * Whose key paid for this call decides what may be shown. Notched's own records do not say it in words: a call on
 * Notched Hosted names `hosted` as its provider and reports a share of the plan. Any other call without billing is the
 * user's own key.
 */
function billingOf(call: unknown): { kind: BillingKind; planShare: number | null; label: string } {
  if (!isRecord(call)) return { kind: "unknown", planShare: null, label: "unrecognized" };
  const billing = call["billing"];
  if (billing === undefined && (call["providerId"] === "hosted" || isNumber(call["allowanceShare"]))) {
    return { kind: "hosted", planShare: isNumber(call["allowanceShare"]) ? (call["allowanceShare"] as number) : null, label: "hosted" };
  }
  if (billing === undefined || billing === "own-key") return { kind: "user-paid", planShare: null, label: typeof billing === "string" ? billing : "own-key (predates hosted)" };
  if (billing === "hosted") return { kind: "hosted", planShare: null, label: "hosted" };
  if (typeof billing === "string") return { kind: "unknown", planShare: null, label: billing };
  if (isRecord(billing)) {
    const path = billing["path"] ?? billing["kind"];
    const planShare = isNumber(billing["planShare"]) ? (billing["planShare"] as number) : null;
    if (path === "hosted") return { kind: "hosted", planShare, label: "hosted" };
    if (path === "own-key") return { kind: "user-paid", planShare: null, label: String(path) };
  }
  return { kind: "unknown", planShare: null, label: "unrecognized billing" };
}

export function windowFor(period: UsagePeriod, now: Date): { start: Date | null; label: string } {
  if (period === "all") return { start: null, label: "All recorded runs" };
  if (period === "7d") return { start: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000), label: "Last 7 days" };
  const start = new Date(now.getTime());
  start.setHours(0, 0, 0, 0);
  return { start, label: "Today (local time)" };
}

interface RunFile {
  runId: string;
  startedAt: string;
  file: string;
}

/**
 * Every run's detail, read a few at a time and in the listing's order. Each detail is several small files; read one
 * run after another, a project with hundreds of runs spent most of a second waiting on the disk.
 */
const DETAIL_READS_AT_ONCE = 16;
async function readDetails(projectRoot: string, runs: readonly RunFile[]): Promise<Array<{ detail: RunDetailView } | { error: unknown }>> {
  const results: Array<{ detail: RunDetailView } | { error: unknown }> = new Array(runs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < runs.length) {
      const index = next++;
      try {
        results[index] = { detail: await readRunDetail(projectRoot, runs[index]!.runId) };
      } catch (error) {
        results[index] = { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DETAIL_READS_AT_ONCE, runs.length) }, worker));
  return results;
}

async function listRuns(stateDir: string, knownStart?: (file: string) => Promise<string | undefined>): Promise<{ runs: RunFile[]; invalid: Array<{ file: string; error: string }> }> {
  const invalid: Array<{ file: string; error: string }> = [];
  let files: string[];
  try {
    files = (await readdir(join(stateDir, "runs"))).filter((file) => file.endsWith(".json")).sort();
  } catch {
    return { runs: [], invalid };
  }
  const runs: RunFile[] = [];
  for (const file of files) {
    const known = await knownStart?.(file);
    if (known !== undefined) {
      runs.push({ runId: file.slice(0, -".json".length), startedAt: known, file });
      continue;
    }
    const text = await readFile(join(stateDir, "runs", file), "utf8").catch(() => undefined);
    if (text === undefined) {
      invalid.push({ file, error: "the run file could not be read" });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      invalid.push({ file, error: "the run file is not valid JSON" });
      continue;
    }
    const expectedId = file.slice(0, -".json".length);
    if (!isRecord(parsed) || parsed["schema"] !== RUN_SCHEMA || parsed["runId"] !== expectedId) {
      invalid.push({ file, error: "the run file is not a valid run record" });
      continue;
    }
    const startedAt = isoOrNull(parsed["startedAt"]);
    if (!startedAt) {
      invalid.push({ file, error: "the run record has no valid startedAt" });
      continue;
    }
    runs.push({ runId: expectedId, startedAt, file });
  }
  return { runs, invalid };
}

export async function readUsageReport(projectRoot: string, period: UsagePeriod, now = new Date()): Promise<UsageReport> {
  const generatedAt = now.toISOString();
  const windowInfo = windowFor(period, now);
  const windowStart = windowInfo.start ? windowInfo.start.toISOString() : null;
  const notes = [
    "Tokens and costs are provider-reported. For a call paid with the user's own key, the cost is the user's own provider bill.",
    "A hosted call is Notched's cost, so no provider cost or exact token count is shown for it; hosted usage is a share of the plan allowance. Money and plan share are never added into one total.",
    "Unreported costs are counted and shown as \"not reported\"; they are never treated as $0 or added to a total.",
    "Requirement results are the builder's own reports, labelled \"reported by the agent\". Waivers (OUT_OF_SCOPE) are the agent's unverified claims, never a pass.",
    "Check results come from receipts written by Notched's Stop gate: Notched ran those checks itself. PASS means the configured checks passed when Notched ran them, not that the task was done.",
    "Supervisor's model calls (its final review, a Profile's evaluators at the stop, and looks when a rule flagged the run) are recorded without a billing field; they are counted as calls paid on your own key, with tokens and cost when reported. A look cancelled at its time limit has no recorded usage, but the provider may still have charged for it; such runs count as having an incomplete cost.",
    "The Was Notched right? counts come only from answers you gave on this machine. They are stored locally and never sent anywhere; no rate is shown until at least one intervention is answered.",
    "Notched has not measured whether planned requirements or the agent's reports were correct.",
  ];
  let stateDir: string;
  try {
    stateDir = await resolveStateDir(projectRoot);
  } catch (error) {
    return {
      available: false,
      reason: `No readable Claude Code state for this project: ${error instanceof Error ? error.message : String(error)}`,
      generatedAt,
      period,
      periodLabel: windowInfo.label,
      windowStart,
      windowEnd: generatedAt,
      stateLocation: join(".notched", "claude-code"),
      totals: { runs: 0, runsInPeriod: 0, firstRunAt: null, lastRunAt: null },
      money: emptyMoney(),
      planning: { byStatus: [], triage: [], triageSkippedCouncil: 0, triageRuns: 0, triageShare: 0, runsWithoutTriage: 0, skipReasons: [] },
      gate: { byVerdict: [], blocks: { total: 0, runsWithBlocks: 0, maxBlocks: 0, histogram: [] }, gateFailed: { runs: 0, runIds: [] }, failingChecks: [], receiptsWithoutVerification: 0, invalidReceipts: [] },
      requirements: { plannedTotal: 0, runsWithRequirements: 0, reported: { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 }, notReported: 0, waivers: { total: 0, runs: 0, runIds: [] }, passWithWaivers: { runs: 0, runIds: [] }, perRun: [] },
      timeline: [],
      reviews: { attempts: 0, runs: 0, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, callsWithReportedCost: 0, callsWithoutReportedCost: 0, reportedCostUsd: null, runIds: [] },
      feedback: { answered: 0, wrong: 0, byKind: [] },
      invalid: { runs: [], council: [], reports: [], feedback: [] },
      notes,
    };
  }

  const listing = await listRuns(stateDir);
  const allRuns = listing.runs;
  const inPeriod = allRuns.filter((run) => windowInfo.start === null || Date.parse(run.startedAt) >= windowInfo.start.getTime());
  const inPeriodIds = new Set(inPeriod.map((run) => run.runId));
  const providerBuckets = new Map<string, Bucket>();
  const modelBuckets = new Map<string, Bucket>();
  const userPaid = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedCost: 0, callsWithCost: 0, callsWithoutCost: 0 };
  const hosted: UsageReport["money"]["hosted"] = { calls: 0, withPlanShare: 0, withoutPlanShare: 0, planShares: [], callList: [] };
  const unknownBilling: UsageReport["money"]["unknownBilling"] = { calls: 0, callList: [] };
  const runsWithIncompleteCost = new Set<string>();

  const statusBuckets = new Map<string, Set<string>>();
  const triageBuckets = new Map<string, { probabilities: number[]; thresholds: number[]; providers: Set<string>; models: Set<string>; tokens: number; costReported: number; costNotReported: number; runIds: Set<string> }>();
  const skipReasons = new Map<string, Set<string>>();
  const verdictBuckets = new Map<string, Set<string>>();
  const blockHistogram = new Map<number, Set<string>>();
  const gateFailed = new Set<string>();
  const failingChecks = new Map<string, { failures: number; runIds: Set<string> }>();
  let receiptsWithoutVerification = 0;
  const invalidReceipts: Array<{ runId: string; file: string; reason: string }> = [];
  let plannedTotal = 0;
  let runsWithRequirements = 0;
  const reported = { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 };
  let notReported = 0;
  const waiverRuns = new Set<string>();
  const passWithWaivers = new Set<string>();
  let waiverTotal = 0;
  const invalidCouncil: Array<{ runId: string; errors: string[] }> = [];
  const invalidReports: Array<{ runId: string; errors: string[] }> = [];
  const perRunRequirements: UsageReport["requirements"]["perRun"] = [];
  const triageRunCount = { ran: 0 };
  const runTimes = new Map(inPeriod.map((run) => [run.runId, run.startedAt]));
  const timelineBuckets = new Map<string, TimelineBucketView>();
  const reviewUsage: ReviewUsageView = { attempts: 0, runs: 0, calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, callsWithReportedCost: 0, callsWithoutReportedCost: 0, reportedCostUsd: null, runIds: [] };
  const reviewRunIds = new Set<string>();
  let reviewReportedCost = 0;
  const allFeedback = await readFeedback(projectRoot);
  const feedback = feedbackSummary(allFeedback.answers, windowInfo.start ? windowInfo.start.getTime() : null);

  function timelineFor(runId: string, call: { tokens: number; costUsd: number | undefined; hosted: boolean; unknown: boolean }): void {
    const startedAt = runTimes.get(runId);
    if (!startedAt) return;
    const key = period === "today" ? startedAt.slice(0, 13) : startedAt.slice(0, 10);
    const label = period === "today" ? `${key.slice(11, 13)}:00` : key;
    const bucket = timelineBuckets.get(key) ?? { key, label, calls: 0, tokens: 0, reportedCostUsd: 0, unreportedCalls: 0, hostedCalls: 0, unknownBillingCalls: 0, runIds: [] };
    if (call.hosted) bucket.hostedCalls += 1;
    else if (call.unknown) bucket.unknownBillingCalls += 1;
    else {
      bucket.calls += 1;
      bucket.tokens += call.tokens;
      if (call.costUsd === undefined) bucket.unreportedCalls += 1;
      else bucket.reportedCostUsd = (bucket.reportedCostUsd ?? 0) + call.costUsd;
    }
    if (!bucket.runIds.includes(runId)) bucket.runIds.push(runId);
    timelineBuckets.set(key, bucket);
  }

  const receiptFiles = await readdir(join(stateDir, "receipts")).catch(() => [] as string[]);
  const receiptsByRun = new Map<string, string[]>();
  for (const file of receiptFiles) {
    if (!file.endsWith(".receipt.json")) continue;
    const runId = file.split(".attempt-")[0] ?? "";
    if (!runId) continue;
    const list = receiptsByRun.get(runId) ?? [];
    list.push(file);
    receiptsByRun.set(runId, list);
  }

  const inPeriodDetails = await readDetails(projectRoot, inPeriod);
  for (const [index, run] of inPeriod.entries()) {
    const read = inPeriodDetails[index]!;
    if ("error" in read) {
      const error = read.error;
      listing.invalid.push({ file: run.file, error: `the run detail could not be read: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const detail: RunDetailView = read.detail;

    // Planning outcomes. "none" means no Council record exists for the run.
    const councilStatus = detail.council.state === "ok" ? detail.council.record.status : detail.council.state === "missing" ? "none" : detail.council.state;
    const statusSet = statusBuckets.get(councilStatus) ?? new Set<string>();
    statusSet.add(run.runId);
    statusBuckets.set(councilStatus, statusSet);
    if (detail.council.state === "invalid") invalidCouncil.push({ runId: run.runId, errors: detail.council.errors });
    if (detail.council.state === "ok") {
      const record: CouncilRunRecord = detail.council.record;
      addCouncilCalls(record, run.runId);
      addTriage(record, run.runId);
      if (record.status === "SKIPPED" || record.status === "UNKNOWN") {
        const reasons = record.reasons.length > 0 ? record.reasons : ["No reason was recorded."];
        for (const reason of reasons) {
          const set = skipReasons.get(reason) ?? new Set<string>();
          set.add(run.runId);
          skipReasons.set(reason, set);
        }
      }
    }

    // Gate outcomes.
    const verdict = detail.gate?.lastVerdict ?? "none";
    const verdictSet = verdictBuckets.get(verdict) ?? new Set<string>();
    verdictSet.add(run.runId);
    verdictBuckets.set(verdict, verdictSet);
    if (detail.gate) {
      const bucket = blockHistogram.get(detail.gate.blocks) ?? new Set<string>();
      bucket.add(run.runId);
      blockHistogram.set(detail.gate.blocks, bucket);
      if (detail.gate.lastVerdict === "PASS" && detail.reportRows.some((row) => row.status === "OUT_OF_SCOPE")) passWithWaivers.add(run.runId);
    }
    if (detail.endReason === "gate-failed") gateFailed.add(run.runId);

    // Supervisor's final review calls count like Council calls: the user's own key paid for them. So do the calls a
    // Profile's own blocks made: evaluators at the stop, and looks when a rule flagged the run.
    for (const attempt of detail.finalReview.attempts) addReviewCalls(attempt, run.runId);
    const profileCalls = await readProfileModelCalls(stateDir, run.runId);
    for (const call of profileCalls.calls) addSupervisorCall(call, run.runId);
    if (profileCalls.cancelledLooks > 0) runsWithIncompleteCost.add(run.runId);

    // Requirements and the agent's report.
    plannedTotal += detail.requirements.length;
    if (detail.requirements.length > 0) runsWithRequirements += 1;
    const runResults = { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 };
    let runWaivers = 0;
    for (const row of detail.reportRows) {
      runResults[row.status] += 1;
      if (row.reportedByAgent) reported[row.status] += 1;
      else notReported += 1;
      if (row.status === "OUT_OF_SCOPE") {
        runWaivers += 1;
        waiverTotal += 1;
        waiverRuns.add(run.runId);
      }
    }
    if (detail.report.state === "invalid") invalidReports.push({ runId: run.runId, errors: detail.report.errors });
    perRunRequirements.push({
      runId: run.runId,
      planned: detail.requirements.length,
      reportState: detail.report.state,
      results: runResults,
      waivers: runWaivers,
      gateVerdict: detail.gate?.lastVerdict ?? null,
      passWithWaivers: detail.gate?.lastVerdict === "PASS" && runWaivers > 0,
    });
  }

  // Check failures from every recorded gate attempt for runs in the period.
  for (const [runId, files] of receiptsByRun) {
    if (!inPeriodIds.has(runId)) continue;
    for (const file of files) {
      let content: string;
      try {
        const resolved = await resolveReceiptFile(projectRoot, join(".notched", "claude-code", "receipts", file));
        if (!resolved.exists) {
          invalidReceipts.push({ runId, file, reason: "the receipt file is missing" });
          continue;
        }
        content = await readFile(resolved.absolute, "utf8");
      } catch (error) {
        invalidReceipts.push({ runId, file, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(content) as unknown;
      } catch {
        invalidReceipts.push({ runId, file, reason: "the receipt is not valid JSON" });
        continue;
      }
      const receipt = isRecord(parsed) && isRecord(parsed["receipt"]) ? parsed["receipt"] : undefined;
      const verification = isRecord(receipt) ? receipt["verification"] : undefined;
      if (!Array.isArray(verification)) {
        receiptsWithoutVerification += 1;
        continue;
      }
      for (const entry of verification) {
        if (!isRecord(entry) || typeof entry["id"] !== "string" || entry["status"] !== "FAIL") continue;
        const current = failingChecks.get(entry["id"]) ?? { failures: 0, runIds: new Set<string>() };
        current.failures += 1;
        current.runIds.add(runId);
        failingChecks.set(entry["id"], current);
      }
    }
  }

  const byProvider = [...providerBuckets.entries()]
    .map(([provider, bucket]) => bucketRow(provider, provider, null, bucket))
    .sort((left, right) => right.calls - left.calls || left.provider.localeCompare(right.provider));
  const byModel = [...modelBuckets.entries()]
    .map(([key, bucket]) => {
      const [provider = "", model = ""] = key.split("::");
      return bucketRow(key, provider, model || null, bucket);
    })
    .sort((left, right) => right.calls - left.calls || left.key.localeCompare(right.key));

  const runsInPeriodCount = inPeriod.length;
  return {
    available: true,
    generatedAt,
    period,
    periodLabel: windowInfo.label,
    windowStart,
    windowEnd: generatedAt,
    stateLocation: join(".notched", "claude-code"),
    totals: {
      runs: allRuns.length,
      runsInPeriod: runsInPeriodCount,
      firstRunAt: allRuns.length > 0 ? allRuns[0]!.startedAt : null,
      lastRunAt: allRuns.length > 0 ? allRuns[allRuns.length - 1]!.startedAt : null,
    },
    money: {
      userPaid: {
        calls: userPaid.calls,
        inputTokens: userPaid.inputTokens,
        outputTokens: userPaid.outputTokens,
        totalTokens: userPaid.totalTokens,
        reportedCostUsd: userPaid.callsWithCost > 0 ? roundCost(userPaid.reportedCost) : null,
        callsWithReportedCost: userPaid.callsWithCost,
        callsWithoutReportedCost: userPaid.callsWithoutCost,
      },
      hosted,
      unknownBilling,
      runsWithIncompleteCost: runsWithIncompleteCost.size,
      shareOfRunsWithIncompleteCost: runsInPeriodCount > 0 ? runsWithIncompleteCost.size / runsInPeriodCount : 0,
      byProvider,
      byModel,
    },
    planning: {
      byStatus: [...statusBuckets.entries()].map(([status, set]) => ({ status, runs: set.size, runIds: [...set].sort() })).sort((left, right) => right.runs - left.runs || left.status.localeCompare(right.status)),
      triage: [...triageBuckets.entries()].map(([status, value]) => ({
        status,
        runs: value.runIds.size,
        probabilities: value.probabilities,
        thresholds: value.thresholds,
        providers: [...value.providers],
        models: [...value.models],
        totalTokens: value.tokens,
        costReportedRuns: value.costReported,
        costNotReportedRuns: value.costNotReported,
        runIds: [...value.runIds].sort(),
      })).sort((left, right) => right.runs - left.runs || left.status.localeCompare(right.status)),
      triageSkippedCouncil: triageBuckets.get("NO_CHANGE_REQUESTED")?.runIds.size ?? 0,
      triageRuns: triageRunCount.ran,
      triageShare: runsInPeriodCount > 0 ? triageRunCount.ran / runsInPeriodCount : 0,
      runsWithoutTriage: Math.max(0, runsInPeriodCount - triageRunCount.ran),
      skipReasons: [...skipReasons.entries()].map(([reason, set]) => ({ reason, count: set.size, runIds: [...set].sort() })).sort((left, right) => right.count - left.count || left.reason.localeCompare(right.reason)),
    },
    gate: {
      byVerdict: [...verdictBuckets.entries()].map(([verdict, set]) => ({ verdict, runs: set.size, runIds: [...set].sort() })).sort((left, right) => right.runs - left.runs || left.verdict.localeCompare(right.verdict)),
      blocks: {
        total: [...blockHistogram.entries()].reduce((total, [blocks, set]) => total + blocks * set.size, 0),
        runsWithBlocks: [...blockHistogram.entries()].filter(([blocks]) => blocks > 0).reduce((total, [, set]) => total + set.size, 0),
        maxBlocks: blockHistogram.size > 0 ? Math.max(...blockHistogram.keys()) : 0,
        histogram: [...blockHistogram.entries()].map(([blocks, set]) => ({ blocks, runs: set.size })).sort((left, right) => left.blocks - right.blocks),
      },
      gateFailed: { runs: gateFailed.size, runIds: [...gateFailed].sort() },
      failingChecks: [...failingChecks.entries()].map(([checkId, value]) => ({ checkId, failures: value.failures, runs: value.runIds.size, runIds: [...value.runIds].sort() })).sort((left, right) => right.failures - left.failures || left.checkId.localeCompare(right.checkId)),
      receiptsWithoutVerification,
      invalidReceipts,
    },
    requirements: {
      plannedTotal,
      runsWithRequirements,
      reported,
      notReported,
      waivers: { total: waiverTotal, runs: waiverRuns.size, runIds: [...waiverRuns].sort() },
      passWithWaivers: { runs: passWithWaivers.size, runIds: [...passWithWaivers].sort() },
      perRun: perRunRequirements.sort((left, right) => left.runId.localeCompare(right.runId)),
    },
    timeline: [...timelineBuckets.values()]
      .sort((left, right) => left.key.localeCompare(right.key))
      .map((bucket) => ({ ...bucket, reportedCostUsd: bucket.calls > bucket.unreportedCalls ? roundCost(bucket.reportedCostUsd ?? 0) : null })),
    reviews: { ...reviewUsage, runIds: [...reviewRunIds].sort() },
    feedback,
    invalid: { runs: listing.invalid, council: invalidCouncil, reports: invalidReports, feedback: allFeedback.invalid },
    notes,
  };

  function addReviewCalls(attempt: FinalReviewAttemptView, runId: string): void {
    reviewUsage.attempts += 1;
    reviewRunIds.add(runId);
    for (const call of attempt.calls) addSupervisorCall(call, runId);
  }

  /** One Supervisor model call (final review, a Profile's evaluator, or a look when a rule flagged). */
  function addSupervisorCall(call: { costUsd?: number | null; inputTokens: number; outputTokens: number; providerId: string; answeredModelId: string }, runId: string): void {
    if (call.providerId === "hosted") {
      reviewUsage.calls += 1;
      hosted.calls += 1;
      hosted.withoutPlanShare += 1;
      hosted.callList.push({ runId, memberId: "supervisor", role: "review", providerId: "hosted", modelId: call.answeredModelId, planShare: null });
      timelineFor(runId, { tokens: 0, costUsd: undefined, hosted: true, unknown: false });
    } else {
      const costUsd = call.costUsd ?? undefined;
      const inputTokens = call.inputTokens;
      const outputTokens = call.outputTokens;
      reviewUsage.calls += 1;
      reviewUsage.inputTokens += inputTokens;
      reviewUsage.outputTokens += outputTokens;
      reviewUsage.totalTokens += inputTokens + outputTokens;
      userPaid.calls += 1;
      userPaid.inputTokens += inputTokens;
      userPaid.outputTokens += outputTokens;
      userPaid.totalTokens += inputTokens + outputTokens;
      if (costUsd === undefined) {
        reviewUsage.callsWithoutReportedCost += 1;
        userPaid.callsWithoutCost += 1;
        runsWithIncompleteCost.add(runId);
      } else {
        reviewUsage.callsWithReportedCost += 1;
        reviewReportedCost += costUsd;
        userPaid.callsWithCost += 1;
        userPaid.reportedCost += costUsd;
      }
      timelineFor(runId, { tokens: inputTokens + outputTokens, costUsd, hosted: false, unknown: false });
      const providerId = call.providerId;
      const modelId = call.answeredModelId;
      addBucket(providerBuckets, providerId);
      addBucket(modelBuckets, `${providerId}::${modelId}`);
      addCall(providerBuckets.get(providerId)!, { role: "review", inputTokens, outputTokens, costUsd, runId });
      addCall(modelBuckets.get(`${providerId}::${modelId}`)!, { role: "review", inputTokens, outputTokens, costUsd, runId });
    }
    reviewUsage.reportedCostUsd = reviewUsage.callsWithReportedCost > 0 ? roundCost(reviewReportedCost) : null;
  }

  function addCouncilCalls(record: CouncilRunRecord, runId: string): void {
    for (const call of record.calls) {
      const billing = billingOf(call);
      const providerId = typeof call.providerId === "string" ? call.providerId : "unknown";
      const modelId = typeof call.answeredModelId === "string" && call.answeredModelId.length > 0 ? call.answeredModelId : String(call.configuredModelId ?? "unknown");
      if (billing.kind === "hosted") {
        hosted.calls += 1;
        if (billing.planShare !== null) {
          hosted.withPlanShare += 1;
          hosted.planShares.push(billing.planShare);
        } else hosted.withoutPlanShare += 1;
        hosted.callList.push({ runId, memberId: String(call.memberId), role: "council", providerId, modelId, planShare: billing.planShare });
        timelineFor(runId, { tokens: 0, costUsd: undefined, hosted: true, unknown: false });
        continue;
      }
      if (billing.kind === "unknown") {
        unknownBilling.calls += 1;
        unknownBilling.callList.push({ runId, memberId: String(call.memberId), role: "council", providerId, modelId, billing: billing.label });
        timelineFor(runId, { tokens: 0, costUsd: undefined, hosted: false, unknown: true });
        continue;
      }
      const costUsd = isNumber(call.costUsd) ? call.costUsd : undefined;
      const inputTokens = isNumber(call.inputTokens) ? call.inputTokens : 0;
      const outputTokens = isNumber(call.outputTokens) ? call.outputTokens : 0;
      timelineFor(runId, { tokens: inputTokens + outputTokens, costUsd, hosted: false, unknown: false });
      userPaid.calls += 1;
      userPaid.inputTokens += inputTokens;
      userPaid.outputTokens += outputTokens;
      userPaid.totalTokens += inputTokens + outputTokens;
      if (costUsd === undefined) userPaid.callsWithoutCost += 1;
      else {
        userPaid.callsWithCost += 1;
        userPaid.reportedCost += costUsd;
      }
      if (costUsd === undefined) runsWithIncompleteCost.add(runId);
      addBucket(providerBuckets, providerId);
      addBucket(modelBuckets, `${providerId}::${modelId}`);
      addCall(providerBuckets.get(providerId)!, { role: "council", inputTokens, outputTokens, costUsd, runId });
      addCall(modelBuckets.get(`${providerId}::${modelId}`)!, { role: "council", inputTokens, outputTokens, costUsd, runId });
    }
  }

  function addTriage(record: CouncilRunRecord, runId: string): void {
    const triage = record.triage;
    if (!isRecord(triage) || typeof triage["status"] !== "string") return;
    triageRunCount.ran += 1;
    const status = triage["status"] as string;
    const value = triageBuckets.get(status) ?? { probabilities: [], thresholds: [], providers: new Set<string>(), models: new Set<string>(), tokens: 0, costReported: 0, costNotReported: 0, runIds: new Set<string>() };
    if (isNumber(triage["probability"])) value.probabilities.push(triage["probability"] as number);
    if (isNumber(triage["threshold"])) value.thresholds.push(triage["threshold"] as number);
    if (typeof triage["providerId"] === "string") value.providers.add(triage["providerId"] as string);
    const modelId = typeof triage["answeredModelId"] === "string" ? (triage["answeredModelId"] as string) : typeof triage["configuredModelId"] === "string" ? (triage["configuredModelId"] as string) : undefined;
    if (modelId) value.models.add(modelId);
    const inputTokens = isNumber(triage["inputTokens"]) ? (triage["inputTokens"] as number) : 0;
    const outputTokens = isNumber(triage["outputTokens"]) ? (triage["outputTokens"] as number) : 0;
    value.tokens += inputTokens + outputTokens;
    value.runIds.add(runId);
    triageBuckets.set(status, value);

    // A quick check that never reached a model (no key, nothing answered, no tokens) made no call to count or pay for.
    const called = typeof triage["answeredModelId"] === "string" || inputTokens + outputTokens > 0 || isNumber(triage["costUsd"]);
    if (!called) return;
    const billing = billingOf(triage);
    if (billing.kind === "hosted") {
      hosted.calls += 1;
      if (billing.planShare !== null) {
        hosted.withPlanShare += 1;
        hosted.planShares.push(billing.planShare);
      } else hosted.withoutPlanShare += 1;
      hosted.callList.push({ runId, memberId: "triage", role: "triage", providerId: typeof triage["providerId"] === "string" ? (triage["providerId"] as string) : "unknown", modelId: modelId ?? "unknown", planShare: billing.planShare });
      timelineFor(runId, { tokens: 0, costUsd: undefined, hosted: true, unknown: false });
      return;
    }
    if (billing.kind === "unknown") {
      unknownBilling.calls += 1;
      unknownBilling.callList.push({ runId, memberId: "triage", role: "triage", providerId: "unknown", modelId: modelId ?? "unknown", billing: billing.label });
      timelineFor(runId, { tokens: 0, costUsd: undefined, hosted: false, unknown: true });
      return;
    }
    const costUsd = isNumber(triage["costUsd"]) ? (triage["costUsd"] as number) : undefined;
    timelineFor(runId, { tokens: inputTokens + outputTokens, costUsd, hosted: false, unknown: false });
    if (costUsd === undefined) value.costNotReported += 1;
    else value.costReported += 1;
    userPaid.calls += 1;
    userPaid.inputTokens += inputTokens;
    userPaid.outputTokens += outputTokens;
    userPaid.totalTokens += inputTokens + outputTokens;
    if (costUsd === undefined) userPaid.callsWithoutCost += 1;
    else {
      userPaid.callsWithCost += 1;
      userPaid.reportedCost += costUsd;
    }
    if (costUsd === undefined) runsWithIncompleteCost.add(runId);
    const providerId = typeof triage["providerId"] === "string" ? (triage["providerId"] as string) : "unknown";
    const triageModel = modelId ?? "unknown";
    addBucket(providerBuckets, providerId);
    addBucket(modelBuckets, `${providerId}::${triageModel}`);
    addCall(providerBuckets.get(providerId)!, { role: "triage", inputTokens, outputTokens, costUsd, runId });
    addCall(modelBuckets.get(`${providerId}::${triageModel}`)!, { role: "triage", inputTokens, outputTokens, costUsd, runId });
  }

  function addBucket(buckets: Map<string, Bucket>, key: string): void {
    if (!buckets.has(key)) buckets.set(key, newBucket());
  }
}

function emptyMoney(): UsageReport["money"] {  return {
    userPaid: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, reportedCostUsd: null, callsWithReportedCost: 0, callsWithoutReportedCost: 0 },
    hosted: { calls: 0, withPlanShare: 0, withoutPlanShare: 0, planShares: [], callList: [] },
    unknownBilling: { calls: 0, callList: [] },
    runsWithIncompleteCost: 0,
    shareOfRunsWithIncompleteCost: 0,
    byProvider: [],
    byModel: [],
  };
}


/**
 * Finished runs already summarised by this process, so Home does not read them again. An entry holds while the files
 * its summary came from (run, Council record, report, receipt) keep their size and modified time. The Profile's edition
 * is not kept: it depends on the library, which can change on its own.
 */
interface KeptSummary {
  files: string[];
  stamp: string;
  summary: Omit<RunSummaryView, "edition">;
  profile: NonNullable<RunDetailView["setup"]>["profile"];
}
const keptSummaries = new Map<string, KeptSummary>();

async function stampOf(files: readonly string[]): Promise<string> {
  const stamps = await Promise.all(files.map((file) => stat(file).then((info) => `${info.mtimeMs}:${info.size}`, () => "-")));
  return stamps.join("|");
}

/** One summary per run for the Home and Runs screens, in reverse chronological order. */
export async function readRunSummaries(projectRoot: string): Promise<{ runs: RunSummaryView[]; invalid: Array<{ file: string; error: string }> }> {
  let stateDir: string;
  try {
    stateDir = await resolveStateDir(projectRoot);
  } catch {
    return { runs: [], invalid: [] };
  }
  const unchanged = new Map<string, KeptSummary>();
  const listing = await listRuns(stateDir, async (file) => {
    const runId = file.slice(0, -".json".length);
    const kept = keptSummaries.get(join(stateDir, runId));
    if (!kept || kept.stamp !== (await stampOf(kept.files))) return undefined;
    unchanged.set(runId, kept);
    return kept.summary.startedAt;
  });
  const library = await listedLibrary();
  const editionOf = (profile: KeptSummary["profile"]): RunSummaryView["edition"] => {
    const edition = profile ? editionForSelection(profile, library.entries) : null;
    return edition ? { editionId: edition.editionId, editionName: edition.editionName, found: edition.found } : null;
  };
  const runs: RunSummaryView[] = [];
  for (const kept of unchanged.values()) runs.push({ ...kept.summary, reported: { ...kept.summary.reported }, edition: editionOf(kept.profile) });
  const fresh = listing.runs.filter((file) => !unchanged.has(file.runId));
  // Stamped before the read, so a file written while it is read is read again next time.
  const stamps = await Promise.all(
    fresh.map(async (file) => {
      const files = [join(stateDir, "runs", file.file), councilRecordPath(stateDir, file.runId), reportPath(file.runId, stateDir)];
      return { files, stamp: await stampOf(files) };
    }),
  );
  const details = await readDetails(projectRoot, fresh);
  for (const [index, file] of fresh.entries()) {
    try {
      const read = details[index]!;
      if ("error" in read) throw read.error;
      const detail = read.detail;
      const councilStatus = detail.council.state === "ok" ? detail.council.record.status : detail.council.state === "missing" ? "none" : detail.council.state;
      const reported = { PASS: 0, FAIL: 0, UNKNOWN: 0, OUT_OF_SCOPE: 0 };
      for (const row of detail.reportRows) reported[row.status] += 1;
      const waivers = reported.OUT_OF_SCOPE;
      const costUsd = detail.council.state === "ok" && isNumber(detail.council.record.totals.costUsd) ? detail.council.record.totals.costUsd : null;
      const profile = detail.setup?.profile ?? null;
      const summary: Omit<RunSummaryView, "edition"> = {
        runId: file.runId,
        startedAt: file.startedAt,
        endedAt: detail.endedAt,
        status: detail.status,
        endReason: detail.endReason,
        durationMs: detail.durationMs,
        gateVerdict: detail.gate?.lastVerdict ?? null,
        blocks: detail.gate?.blocks ?? null,
        councilStatus,
        planned: detail.requirements.length,
        reported,
        waivers,
        passWithWaivers: detail.gate?.lastVerdict === "PASS" && waivers > 0,
        costUsd,
        costReported: costUsd !== null,
        receiptPath: detail.receipt?.path ?? null,
        receiptValid: detail.receipt?.exists ? (detail.receipt.verification?.valid ?? null) : null,
        planProblem: detail.planProblem,
        promptLength: detail.prompt.length,
        setupProblem: detail.setupProblem,
        advisory: detail.setup?.requirements === "advisory",
        gateRepeats: detail.gate?.repeats ?? null,
      };
      runs.push({ ...summary, edition: editionOf(profile) });
      if (detail.status !== "active") {
        const { files, stamp } = stamps[index]!;
        // The receipt's path is known only after the read; its stamp is taken now.
        const receipt = detail.receipt ? [resolve(projectRoot, detail.receipt.path)] : [];
        keptSummaries.set(join(stateDir, file.runId), { files: [...files, ...receipt], stamp: [stamp, ...(receipt.length ? [await stampOf(receipt)] : [])].join("|"), summary, profile });
      }
    } catch (error) {
      listing.invalid.push({ file: file.file, error: `the run summary could not be built: ${error instanceof Error ? error.message : String(error)}` });
    }
  }
  runs.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt));
  return { runs, invalid: listing.invalid };
}
