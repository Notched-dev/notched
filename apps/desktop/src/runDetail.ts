// Read-only run detail for the Desktop: Council plan, the run's requirements, the builder's reported results, and
// the Stop-gate result. Every file is read through the adapter's validated readers where one exists; malformed
// records are reported as invalid and are never presented as fact.
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  readCouncilRecord,
  readRequirementReport,
  RunStore,
  type CaughtItem,
  type CouncilRunRecord,
  type RequirementReportRead,
} from "@notched/adapter-claude-code";
import { verifyLocalReceipt, verifyReceiptV2, type LocalReceiptEnvelope } from "@notched/receipts";
import { readFinalReviews, type FinalReviewRead } from "./finalReview.js";
import { readRunFeedback, type FeedbackAnswerView } from "./feedback.js";

export interface RunGateView {
  blocks: number;
  lastVerdict: "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED";
  reasons: string[];
  receiptPath: string | null;
  /** How many gate attempts in a row ended with the same result; the stuck guard releases at 3. */
  repeats: number | null;
  /** What Notched itself saw this agent do to the project's tests and checks. */
  caught: CaughtItem[];
}

export interface RunSetupView {
  profile: { profileId: string; version: string; intensityId: string; packageHash: string } | null;
  plan: boolean;
  supervise: boolean;
  gate: boolean;
  requirements: "required" | "advisory" | null;
  /** Supervisor's final review at the stop, when this edition has it. */
  finalReview: { blockOn: "contradicted" | "unverified" } | null;
  notes: string[];
}

/** One Stop-gate attempt, for the per-attempt feedback buttons. */
export interface RunAttemptView {
  attempt: number;
  verdict: "PASS" | "FAIL" | "UNKNOWN" | "SKIPPED" | null;
  /** True when this attempt's verdict blocked the stop. */
  blocked: boolean;
  receiptPath: string;
}

export interface ReportRowView {
  id: string;
  description: string;
  /** OUT_OF_SCOPE is the agent's own unverified waiver, never a pass. */
  status: "PASS" | "FAIL" | "UNKNOWN" | "OUT_OF_SCOPE";
  summary: string;
  /** True only when this row comes from a valid report written by the agent. */
  reportedByAgent: boolean;
}

export interface ReceiptCheckView {
  id: string;
  status: "PASS" | "FAIL" | "UNKNOWN";
  summary: string;
  /** A Profile evaluator's verdict: one model's judgment of the evidence, not a check Notched ran. */
  judgment?: true;
}

/**
 * What checking a receipt file found. Receipt 2 adds: how much of it this version understood, the verdict it may show
 * (UNKNOWN when a critical part is beyond it), and how many signatures it carries.
 */
export interface ReceiptVerificationView {
  valid: boolean;
  reason: string;
  format?: "1.x" | "2.x";
  verdictForReader?: "PASS" | "FAIL" | "UNKNOWN";
  understood?: "full" | "partial" | "none";
  signatures?: number;
}

export interface ReceiptView {
  path: string;
  exists: boolean;
  verification: ReceiptVerificationView | null;
  checks: ReceiptCheckView[];
}

export interface RunDetailView {
  runId: string;
  flowId: string;
  sessionId: string;
  status: "active" | "ended";
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
  durationMs: number;
  prompt: { sha256: string; length: number; shortHash: string };
  requirements: Array<{ id: string; description: string }>;
  planProblem: string | null;
  /** The Profile, intensity, and switches this run followed. Null when the run had no project choice. */
  setup: RunSetupView | null;
  /** Why the run could not follow the project's choice; it then ran checks only. */
  setupProblem: string | null;
  council:
    | { state: "missing" }
    | { state: "invalid"; errors: string[] }
    | { state: "ok"; record: CouncilRunRecord };
  report: RequirementReportRead;
  reportRows: ReportRowView[];
  gate: RunGateView | null;
  gateErrors: string[];
  receipt: ReceiptView | null;
  /** Every recorded Stop-gate attempt for this run, oldest first. */
  attempts: RunAttemptView[];
  /** Supervisor's final review records for this run, newest attempt last. */
  finalReview: FinalReviewRead;
  /** When a background task's result continued this run (it was reopened if it had stopped). */
  continuedAt: string[];
  /**
   * An active run with no activity for ABANDONED_AFTER_MS: its session most likely closed before the agent stopped,
   * so the Stop gate never ran. Shown as "never finished", not as still working; nothing was checked.
   */
  abandoned: boolean;
  /** Messages the user sent while the agent was working, which joined this run: when, and how many to-dos each added. */
  messages: Array<{ at: string; added: number }>;
  /** The user's local right/wrong answers about this run's interventions. */
  feedback: { answers: FeedbackAnswerView[]; invalid: Array<{ file: string; line: number; error: string }> };
}

export interface ReceiptFileView {
  path: string;
  content: string;
  verification: ReceiptVerificationView | null;
  checks: ReceiptCheckView[];
}

const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const VERDICTS = new Set(["PASS", "FAIL", "UNKNOWN", "SKIPPED"]);

export async function resolveStateDir(projectRoot: string): Promise<string> {
  const rootReal = await realpath(projectRoot);
  const stateDir = join(rootReal, ".notched", "claude-code");
  const stateReal = await realpath(stateDir);
  if (!within(rootReal, stateReal)) throw new Error("The Claude Code state directory resolves outside the project root.");
  return stateReal;
}

function within(base: string, target: string): boolean {
  const pathFromBase = relative(base, target);
  return pathFromBase === "" || (!pathFromBase.startsWith(`..${sep}`) && pathFromBase !== ".." && !isAbsolute(pathFromBase));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readGate(value: unknown): { gate: RunGateView | null; errors: string[] } {
  if (value === undefined) return { gate: null, errors: [] };
  if (!isRecord(value)) return { gate: null, errors: ["The run's gate field is not an object; nothing is shown from it."] };
  const errors: string[] = [];
  const blocks = value["blocks"];
  if (!Number.isSafeInteger(blocks) || (blocks as number) < 0) errors.push("gate.blocks must be a non-negative integer.");
  const lastVerdict = value["lastVerdict"];
  if (typeof lastVerdict !== "string" || !VERDICTS.has(lastVerdict)) errors.push("gate.lastVerdict must be PASS, FAIL, UNKNOWN, or SKIPPED.");
  const reasons = value["reasons"];
  if (!Array.isArray(reasons) || !reasons.every((reason) => typeof reason === "string")) errors.push("gate.reasons must be a list of strings.");
  const receiptPath = value["receiptPath"];
  if (receiptPath !== undefined && typeof receiptPath !== "string") errors.push("gate.receiptPath must be a string.");
  const repeats = value["repeats"];
  if (repeats !== undefined && (!Number.isSafeInteger(repeats) || (repeats as number) < 0)) errors.push("gate.repeats must be a non-negative integer.");
  if (errors.length > 0) return { gate: null, errors };
  return {
    gate: {
      blocks: blocks as number,
      lastVerdict: lastVerdict as RunGateView["lastVerdict"],
      reasons: [...(reasons as string[])],
      receiptPath: typeof receiptPath === "string" ? receiptPath : null,
      repeats: typeof repeats === "number" ? repeats : null,
      caught: Array.isArray(value["caught"]) ? value["caught"].filter(isCaughtItem) : [],
    },
    errors: [],
  };
}

function isCaughtItem(value: unknown): value is CaughtItem {
  return isRecord(value) && ["tests-removed", "tests-switched-off", "checks-changed"].includes(value["kind"] as string)
    && Array.isArray(value["names"]) && value["names"].length > 0 && value["names"].every((name) => typeof name === "string")
    && Number.isSafeInteger(value["count"]) && Number.isSafeInteger(value["attempt"]) && (value["attempt"] as number) > 0;
}

function readSetup(value: unknown): RunSetupView | null {
  if (!isRecord(value)) return null;
  const profile = isRecord(value["profile"]) ? value["profile"] : undefined;
  const requirements = value["requirements"];
  const finalReviewRaw = value["finalReview"];
  const blockOn = isRecord(finalReviewRaw) ? finalReviewRaw["blockOn"] : undefined;
  return {
    profile:
      profile && typeof profile["profileId"] === "string" && typeof profile["version"] === "string" && typeof profile["intensityId"] === "string"
        ? {
            profileId: profile["profileId"],
            version: profile["version"],
            intensityId: profile["intensityId"],
            packageHash: typeof profile["packageHash"] === "string" ? profile["packageHash"] : "",
          }
        : null,
    plan: value["plan"] === true,
    supervise: value["supervise"] === true,
    gate: value["gate"] === true,
    requirements: requirements === "required" || requirements === "advisory" ? requirements : null,
    finalReview: blockOn === "contradicted" || blockOn === "unverified" ? { blockOn } : null,
    notes: Array.isArray(value["notes"]) ? value["notes"].filter((note): note is string => typeof note === "string") : [],
  };
}

const RECEIPT_ATTEMPT = /\.attempt-(\d+)\.receipt\.json$/;

/**
 * The receipts folder's file names, read again only when the folder changed (a new receipt changes its modified
 * time). Lists and summaries read every run's attempts, and listing a folder of hundreds of receipts once per run was
 * most of their time.
 */
const receiptListings = new Map<string, { mtimeMs: number; names: string[] }>();
async function receiptNames(dir: string): Promise<string[]> {
  const { mtimeMs } = await stat(dir);
  const cached = receiptListings.get(dir);
  if (cached && cached.mtimeMs === mtimeMs) return cached.names;
  const names = await readdir(dir);
  receiptListings.set(dir, { mtimeMs, names });
  return names;
}

/** Lists the attempt receipts for one run so each Stop-gate block can get its own feedback buttons. */
async function readAttempts(stateDir: string, runId: string): Promise<RunAttemptView[]> {
  const dir = join(stateDir, "receipts");
  let names: string[];
  try {
    names = (await receiptNames(dir)).filter((name) => name.startsWith(`${runId}.attempt-`) && RECEIPT_ATTEMPT.test(name)).sort();
  } catch {
    return [];
  }
  const attempts: RunAttemptView[] = [];
  for (const name of names) {
    const match = RECEIPT_ATTEMPT.exec(name);
    const attempt = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(attempt) || attempt < 1) continue;
    let verdict: RunAttemptView["verdict"] = null;
    try {
      const text = await readFile(join(dir, name), "utf8");
      const parsed: unknown = JSON.parse(text);
      const receipt = isRecord(parsed) && isRecord(parsed["receipt"]) ? parsed["receipt"] : undefined;
      const gate = receipt && isRecord(receipt["gate"]) ? receipt["gate"] : undefined;
      const value = gate ? gate["verdict"] : undefined;
      if (value === "PASS" || value === "FAIL" || value === "UNKNOWN" || value === "SKIPPED") verdict = value;
    } catch {
      verdict = null;
    }
    attempts.push({
      attempt,
      verdict,
      blocked: verdict === "FAIL" || verdict === "UNKNOWN",
      receiptPath: `.notched/claude-code/receipts/${name}`,
    });
  }
  attempts.sort((left, right) => left.attempt - right.attempt);
  return attempts;
}

/** Resolves a recorded (project-relative) receipt path and confines it to the Claude Code state directory. */
export async function resolveReceiptFile(projectRoot: string, receiptPath: string): Promise<{ absolute: string; exists: boolean }> {
  const stateDir = await resolveStateDir(projectRoot);
  const absolute = resolve(projectRoot, receiptPath);
  if (!within(stateDir, absolute)) throw new Error("The recorded receipt path resolves outside the Claude Code state directory.");
  if (!absolute.endsWith(".receipt.json")) throw new Error("The recorded receipt path is not a .receipt.json file.");
  try {
    const real = await realpath(absolute);
    if (!within(stateDir, real)) throw new Error("The recorded receipt path resolves outside the Claude Code state directory.");
    return { absolute: real, exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { absolute, exists: false };
    throw error;
  }
}

/**
 * Verification of a receipt's exact text, kept: the same bytes always verify the same way, and lists verify every
 * run's receipt on each request. Any change to the file is different text, so it is verified again.
 */
const verifiedReceipts = new Map<string, ReturnType<typeof verifyEnvelopeNow>>();
const MAX_VERIFIED = 5_000;
function verifyEnvelope(content: string): ReturnType<typeof verifyEnvelopeNow> {
  const known = verifiedReceipts.get(content);
  if (known) return known;
  if (verifiedReceipts.size >= MAX_VERIFIED) verifiedReceipts.clear();
  const result = verifyEnvelopeNow(content);
  verifiedReceipts.set(content, result);
  return result;
}

async function verifyEnvelopeNow(content: string): Promise<{
  verification: ReceiptVerificationView | null;
  envelope: LocalReceiptEnvelope | null;
  checks: ReceiptCheckView[];
}> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return { verification: { valid: false, reason: "The receipt file is not valid JSON." }, envelope: null, checks: [] };
  }
  if (isRecord(parsed) && parsed["format"] === "notched.receipt/2") {
    // Receipt 2 (written since 2026-12-03). Signatures are listed; this view has no keys, so it does not check them.
    const checks = readReceiptChecks(parsed["receipt"]);
    const result = await verifyReceiptV2(parsed);
    return {
      verification: { valid: result.valid, reason: result.reason, format: "2.x", verdictForReader: result.verdictForReader, understood: result.understood, signatures: result.signatures.length },
      envelope: null,
      checks,
    };
  }
  if (!isRecord(parsed) || !isRecord(parsed["receipt"]) || !isRecord(parsed["integrity"])) {
    return { verification: { valid: false, reason: "The receipt file is not a receipt envelope." }, envelope: null, checks: [] };
  }
  const envelope = parsed as unknown as LocalReceiptEnvelope;
  const checks = readReceiptChecks(parsed["receipt"]);
  try {
    const result = verifyLocalReceipt(envelope);
    return { verification: { valid: result.valid, reason: result.reason, format: "1.x" }, envelope, checks };
  } catch (error) {
    return { verification: { valid: false, reason: `Receipt verification could not run: ${error instanceof Error ? error.message : String(error)}` }, envelope, checks };
  }
}

/**
 * A Profile evaluator's verdict is one model's judgment: its summary starts "Model judgment (<model>) for '<block>'"
 * (or "Evaluator '<block>'" when it could not run), and its evidence is the evaluator record. Guards and required
 * checks are things Notched ran itself.
 */
export function isModelJudgment(summary: string, evidenceRefs: readonly string[] = []): boolean {
  return summary.startsWith("Model judgment") || summary.startsWith("Evaluator '") || evidenceRefs.some((ref) => ref.includes("/claude-code/evaluators/"));
}

export function readReceiptChecks(receipt: unknown): ReceiptCheckView[] {
  if (!isRecord(receipt) || !Array.isArray(receipt["verification"])) return [];
  const checks: ReceiptCheckView[] = [];
  for (const entry of receipt["verification"]) {
    if (!isRecord(entry) || typeof entry["id"] !== "string") continue;
    const status = entry["status"];
    if (status !== "PASS" && status !== "FAIL" && status !== "UNKNOWN") continue;
    const summary = typeof entry["summary"] === "string" ? entry["summary"] : "";
    // Evaluators write their verdict as "Model judgment (<model>) for '<block>': ..." (apps/claude-code-hook/src/evaluator.ts).
    // An evaluator that could not run is not a check Notched ran either.
    const judgment = entry["id"].startsWith("profile-") && (summary.startsWith("Model judgment") || summary.startsWith("Evaluator '"));
    checks.push({ id: entry["id"], status, summary, ...(judgment ? { judgment: true as const } : {}) });
  }
  // A v2 edition's stop steps (required checks, guards, evaluators) are the receipt's evaluators, not its verification.
  for (const entry of Array.isArray(receipt["evaluators"]) ? receipt["evaluators"] : []) {
    if (!isRecord(entry) || typeof entry["id"] !== "string" || !isRecord(entry["result"])) continue;
    const result = entry["result"];
    const status = result["status"];
    if (status !== "PASS" && status !== "FAIL" && status !== "UNKNOWN") continue;
    if (checks.some((check) => check.id === entry["id"])) continue;
    const summary = typeof result["summary"] === "string" ? result["summary"] : "";
    const refs = Array.isArray(result["evidenceRefs"]) ? result["evidenceRefs"].map(String) : [];
    checks.push({ id: entry["id"], status, summary, ...(isModelJudgment(summary, refs) ? { judgment: true as const } : {}) });
  }
  return checks;
}

export const ABANDONED_AFTER_MS = 6 * 60 * 60 * 1000;

/** The latest time the run's record shows anything happening: its start, a continued turn, or a message that joined. */
function lastActivity(run: { startedAt: string; continuedAt?: unknown; messages?: unknown }): number {
  const times = [run.startedAt];
  if (Array.isArray(run.continuedAt)) for (const item of run.continuedAt) if (typeof item === "string") times.push(item);
  if (Array.isArray(run.messages)) for (const item of run.messages) if (isRecord(item) && typeof item.at === "string") times.push(item.at);
  return Math.max(...times.map((time) => Date.parse(time)).filter((value) => Number.isFinite(value)));
}

export async function readRunDetail(projectRoot: string, runId: string): Promise<RunDetailView> {
  if (!RUN_ID.test(runId)) throw new Error("runId is not a valid run id.");
  const stateDir = await resolveStateDir(projectRoot);
  const run = await new RunStore(stateDir).loadRun(runId);
  if (!run) throw new Error(`No run '${runId}' was found in this project's Claude Code state.`);

  const council = await readCouncilRecord(stateDir, runId);
  const requirements = Array.isArray(run.requirements) ? run.requirements.map((item) => ({ id: item.id, description: item.description })) : [];
  const report = await readRequirementReport(stateDir, runId, requirements);
  const reported = new Map(report.state === "ok" ? report.results.map((result) => [result.requirementId, result]) : []);
  const reportRows: ReportRowView[] = requirements.map((requirement) => {
    const result = reported.get(requirement.id);
    if (result) return { id: requirement.id, description: requirement.description, status: result.status, summary: result.summary, reportedByAgent: true };
    return {
      id: requirement.id,
      description: requirement.description,
      status: "UNKNOWN",
      summary:
        report.state === "missing"
          ? "No report was written for this run, so this requirement is UNKNOWN."
          : report.state === "invalid"
            ? "The report is invalid, so nothing from it is shown as fact; this requirement is UNKNOWN."
            : "The report did not cover this requirement, so it is UNKNOWN.",
      reportedByAgent: false,
    };
  });

  const { gate, errors: gateErrors } = readGate(run.gate);
  let receipt: ReceiptView | null = null;
  if (gate?.receiptPath) {
    try {
      const resolved = await resolveReceiptFile(projectRoot, gate.receiptPath);
      let verification: ReceiptVerificationView | null = null;
      let checks: ReceiptCheckView[] = [];
      if (resolved.exists) {
        const content = await readFile(resolved.absolute, "utf8");
        const verified = await verifyEnvelope(content);
        verification = verified.verification;
        checks = verified.checks;
      }
      receipt = { path: gate.receiptPath, exists: resolved.exists, verification, checks };
    } catch (error) {
      receipt = { path: gate.receiptPath, exists: false, verification: { valid: false, reason: error instanceof Error ? error.message : String(error) }, checks: [] };
    }
  }

  const endedAt = typeof run.endedAt === "string" ? run.endedAt : null;
  const end = endedAt ?? new Date().toISOString();
  const [attempts, finalReview, feedback] = await Promise.all([
    readAttempts(stateDir, run.runId),
    readFinalReviews(stateDir, run.runId),
    readRunFeedback(projectRoot, run.runId),
  ]);
  return {
    runId: run.runId,
    flowId: run.flowId,
    sessionId: run.sessionId,
    status: run.status,
    startedAt: run.startedAt,
    endedAt,
    endReason: typeof run.endReason === "string" ? run.endReason : null,
    durationMs: Math.max(0, Date.parse(end) - Date.parse(run.startedAt)),
    prompt: { sha256: run.prompt.sha256, length: run.prompt.length, shortHash: `${run.prompt.sha256.slice(0, 19)}…` },
    requirements,
    planProblem: typeof run.planProblem === "string" ? run.planProblem : null,
    setup: readSetup(run.setup),
    setupProblem: typeof run.setupProblem === "string" && run.setupProblem.trim().length > 0 ? run.setupProblem : null,
    council,
    report,
    reportRows,
    gate,
    gateErrors,
    receipt,
    attempts,
    finalReview,
    feedback,
    continuedAt: Array.isArray(run.continuedAt) ? run.continuedAt.filter((item): item is string => typeof item === "string") : [],
    abandoned: run.status === "active" && Date.now() - lastActivity(run) > ABANDONED_AFTER_MS,
    messages: Array.isArray(run.messages) ? run.messages.flatMap((item) => (isRecord(item) && typeof item.at === "string" ? [{ at: item.at, added: Array.isArray(item.requirementIds) ? item.requirementIds.length : 0 }] : [])) : [],
  };
}

export async function readReceiptFile(projectRoot: string, receiptPath: string): Promise<ReceiptFileView> {
  const resolved = await resolveReceiptFile(projectRoot, receiptPath);
  if (!resolved.exists) throw new Error("The recorded receipt file does not exist.");
  const content = await readFile(resolved.absolute, "utf8");
  const verified = await verifyEnvelope(content);
  return { path: receiptPath, content, verification: verified.verification, checks: verified.checks };
}
