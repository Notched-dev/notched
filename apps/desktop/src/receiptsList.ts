// Receipts: every run across the projects where Notched has run, finished or not. A run with a receipt shows it as a
// readable report; a run without one says why in plain words. Nothing here invents a receipt or a verdict: every value
// comes from the run record, the receipt file, or Supervisor's review record, read through the validated readers.
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { projectKey, readSeenProjects } from "@notched/home";
import { chickenFor, showChicken, type Chicken } from "./chicken.js";
import type { ScreenRoutes } from "./routes.js";
import { isModelJudgment, readReceiptFile, readRunDetail, resolveReceiptFile, resolveStateDir, type RunDetailView } from "./runDetail.js";
import { editionForSelection, listedLibrary } from "./library.js";
import { readRunModelCalls } from "./modelCalls.js";
import { LIMITATION_CODES, limitationCode } from "@notched/receipts";

const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_ROWS = 300;
const PERIODS = { "7d": 7, "30d": 30, all: null } as const;
type Period = keyof typeof PERIODS;

export interface ReceiptRow {
  project: string;
  projectName: string;
  runId: string;
  startedAt: string;
  endedAt: string | null;
  running: boolean;
  /** Active but quiet for hours: the session most likely closed before the stop (see RunDetailView.abandoned). */
  abandoned: boolean;
  edition: string | null;
  /** The receipt's gate verdict; null when the run has no receipt. */
  verdict: "PASS" | "FAIL" | "UNKNOWN" | null;
  /** A receipt that records the run was not checked (receipt schema 1.2 `outcome.kind: "not-checked"`). */
  notChecked: boolean;
  receiptPath: string | null;
  /** Plain reason, shown when there is no receipt or the run was not checked. */
  why: string | null;
  /** How often the Stop gate kept the agent from finishing in this run. */
  blocks: number;
  /** The gate's last decision, including SKIPPED (null when the gate never ran). */
  gateVerdict: string | null;
  endReason: string | null;
  /** The same gate result repeated this many times (the stuck guard ends a run after that). */
  gateRepeats: number;
  setupProblem: string | null;
  /** To-dos Council planned for the run. */
  planned: number;
  /** The to-dos only guided the agent (they do not affect the result). */
  advisory: boolean;
  /** The limitation codes of the run's receipt: what it does not establish. A 1.x receipt's sentences are coded here. */
  limitations: string[];
  /** Only on a run where Notched itself saw the agent remove or weaken a test or change a check (see chicken.ts). */
  chicken?: Chicken;
}

/** What each limitation code means, for the list's filter. Codes only conversions or unknown sentences get are added. */
export const LIMITATION_MEANINGS: Record<string, string> = {
  ...Object.fromEntries(LIMITATION_CODES.map((item) => [item.code, item.meaning])),
  other: "A limitation no code covers yet.",
  "said-by-v1": "A sentence kept from a converted 1.x receipt.",
  "converted-from-v1": "Converted from an older 1.x receipt.",
};

export const receiptRoutes: ScreenRoutes = async (url, method, _request, response, h) => {
  if (method !== "GET" || !url.pathname.startsWith("/api/receipts")) return false;
  if (url.pathname === "/api/receipts") {
    const periodParam = url.searchParams.get("period") ?? "7d";
    if (!(periodParam in PERIODS)) h.fail(400, "period must be 7d, 30d, or all.");
    const projects = await knownProjects(h.projectRoot);
    const only = url.searchParams.get("project");
    const chosen = only ? projects.filter((project) => projectKey(project.path) === projectKey(only)) : projects;
    if (only && chosen.length === 0) h.fail(400, "project must be one of the projects Notched has run in.");
    const rows = await listReceiptRows(chosen, periodParam as Period);
    h.sendJson(response, 200, { period: periodParam, projects: projects.map(({ path, name }) => ({ path, name })), rows: rows.slice(0, MAX_ROWS), truncated: rows.length > MAX_ROWS, limitationMeanings: LIMITATION_MEANINGS });
    return true;
  }
  if (url.pathname === "/api/receipts/one" || url.pathname === "/api/receipts/raw") {
    const { project, runId } = await validTarget(url, h);
    const detail = await readRunDetail(project.path, runId).catch((error: unknown) => h.fail(404, error instanceof Error ? error.message : String(error)));
    const receiptPath = await receiptFor(project.path, detail);
    if (url.pathname === "/api/receipts/raw") {
      if (!receiptPath) return h.fail(404, "This run has no receipt.");
      const file = await readReceiptFile(project.path, receiptPath);
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${runId}.receipt.json"`,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      response.end(file.content);
      return true;
    }
    h.sendJson(response, 200, await buildReport(project, detail, receiptPath));
    return true;
  }
  return false;
};

interface Project { path: string; name: string }

async function knownProjects(currentRoot: string): Promise<Project[]> {
  const seen = await readSeenProjects();
  const list: Project[] = [];
  const keys = new Set<string>();
  for (const candidate of [{ path: currentRoot }, ...seen]) {
    const key = projectKey(candidate.path);
    if (keys.has(key)) continue;
    keys.add(key);
    try {
      if (!(await stat(candidate.path)).isDirectory()) continue;
    } catch {
      continue;
    }
    list.push({ path: resolve(candidate.path), name: candidate.path.split(/[\\/]/).filter(Boolean).at(-1) ?? candidate.path });
  }
  return list;
}

/** The known project (the current one, or one Notched has run in) that `requested` names; undefined otherwise. */
export async function resolveKnownProject(currentRoot: string, requested: string): Promise<string | undefined> {
  return (await knownProjects(currentRoot)).find((item) => projectKey(item.path) === projectKey(requested))?.path;
}

async function validTarget(url: URL, h: Parameters<ScreenRoutes>[4]): Promise<{ project: Project; runId: string }> {
  const runId = url.searchParams.get("runId") ?? "";
  if (!RUN_ID.test(runId)) h.fail(400, "runId is not a valid run id.");
  const requested = url.searchParams.get("project") ?? "";
  if (!requested.trim()) h.fail(400, "project is required.");
  const project = (await knownProjects(h.projectRoot)).find((item) => projectKey(item.path) === projectKey(requested));
  if (!project) h.fail(400, "project must be one of the projects Notched has run in.");
  return { project, runId };
}

async function listReceiptRows(projects: Project[], period: Period): Promise<ReceiptRow[]> {
  const days = PERIODS[period];
  const since = days === null ? 0 : Date.now() - days * 86_400_000;
  const library = await listedLibrary();
  const chickens = await showChicken();
  const rows: ReceiptRow[] = [];
  for (const project of projects) {
    let stateDir: string;
    try {
      stateDir = await resolveStateDir(project.path);
    } catch {
      continue;
    }
    // Newest run files first; run files are rewritten when a run ends, so their time is close to the run's end.
    const files = await readdir(join(stateDir, "runs")).catch(() => [] as string[]);
    const dated: Array<{ runId: string; time: number }> = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const runId = file.slice(0, -5);
      if (!RUN_ID.test(runId)) continue;
      const info = await stat(join(stateDir, "runs", file)).catch(() => null);
      if (info && info.mtimeMs >= since) dated.push({ runId, time: info.mtimeMs });
    }
    dated.sort((a, b) => b.time - a.time);
    for (const { runId } of dated.slice(0, MAX_ROWS + 1)) {
      let detail: RunDetailView;
      try {
        detail = await readRunDetail(project.path, runId);
      } catch {
        continue;
      }
      if (Date.parse(detail.startedAt) < since) continue;
      const receiptPath = await receiptFor(project.path, detail);
      const outcome = receiptPath ? await receiptOutcome(project.path, receiptPath) : null;
      const edition = detail.setup?.profile ? editionForSelection(detail.setup.profile, library.entries).editionName : null;
      const chicken = chickens ? chickenFor(detail, outcome?.verdict ?? null) : null;
      rows.push({
        ...(chicken ? { chicken } : {}),
        project: project.path,
        projectName: project.name,
        runId,
        startedAt: detail.startedAt,
        endedAt: detail.endedAt,
        running: detail.status === "active" && !detail.abandoned,
        abandoned: detail.abandoned,
        edition,
        verdict: outcome?.verdict ?? null,
        notChecked: outcome?.notChecked ?? false,
        receiptPath,
        why: outcome?.notChecked ? outcome.reason : receiptPath ? null : whyNoReceipt(detail),
        blocks: detail.gate?.blocks ?? 0,
        gateVerdict: detail.gate?.lastVerdict ?? null,
        endReason: detail.endReason ?? null,
        gateRepeats: detail.gate?.repeats ?? 0,
        setupProblem: detail.setupProblem ?? null,
        planned: detail.requirements?.length ?? 0,
        advisory: detail.setup?.requirements === "advisory",
        limitations: outcome?.limitations ?? [],
      });
    }
  }
  rows.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return rows;
}

/** The run's receipt: the gate's last receipt, or a "not-checked" receipt (schema 1.2) when one exists. */
async function receiptFor(projectRoot: string, detail: RunDetailView): Promise<string | null> {
  if (detail.receipt?.exists) return detail.receipt.path;
  const notChecked = `.notched/claude-code/receipts/${detail.runId}.not-checked.receipt.json`;
  try {
    const resolved = await resolveReceiptFile(projectRoot, notChecked);
    return resolved.exists ? notChecked : null;
  } catch {
    return null;
  }
}

async function receiptOutcome(projectRoot: string, receiptPath: string): Promise<{ verdict: "PASS" | "FAIL" | "UNKNOWN" | null; notChecked: boolean; reason: string | null; limitations: string[] } | null> {
  try {
    const file = await readReceiptFile(projectRoot, receiptPath);
    const receipt = (JSON.parse(file.content) as { receipt?: Record<string, unknown> }).receipt ?? {};
    const gate = receipt["gate"] as { verdict?: unknown } | undefined;
    const verdict = gate?.verdict === "PASS" || gate?.verdict === "FAIL" || gate?.verdict === "UNKNOWN" ? gate.verdict : null;
    const outcome = receipt["outcome"] as { kind?: unknown; reason?: unknown } | undefined;
    const notChecked = outcome?.kind === "not-checked";
    const limitations = [...new Set(codedLimitations(receipt["limitations"]).map((item) => item.code))];
    return { verdict, notChecked, reason: limitations.includes("skipped-by-user") ? "You left Notched out of this message." : notChecked ? plainNotChecked(typeof outcome?.reason === "string" ? outcome.reason : "") : null, limitations };
  } catch {
    return { verdict: null, notChecked: false, reason: null, limitations: [] };
  }
}

/** Plain words for a schema-1.2 "not-checked" reason code; unknown codes pass through as written. */
function plainNotChecked(reason: string): string {
  const words: Record<string, string> = {
    "no-change": "Nothing changed, so there was nothing to check.",
    "no-checks": "No checks were found in this project, so Notched could not check the work.",
    "no-gate-step": "This run had no final check.",
    "session-ended": "The session ended before the agent stopped, so Notched never checked.",
    superseded: "A new prompt started before this one was checked.",
  };
  return words[reason] ?? (reason || "Notched did not check this run.");
}

/**
 * A receipt's limitations as { code, text }. 2.0 stores both; a 1.x sentence gets its code here, the same table the
 * 2.0 writer uses, so filters work on older receipts too. Sentences 2.0 says with a field are left out, as the writer
 * does.
 */
export function codedLimitations(value: unknown): Array<{ code: string; text: string }> {
  const out: Array<{ code: string; text: string }> = [];
  for (const item of Array.isArray(value) ? value : []) {
    if (typeof item === "string") {
      const code = limitationCode(item);
      if (code !== null) out.push({ code, text: item });
    } else if (item && typeof item === "object" && typeof (item as Record<string, unknown>)["text"] === "string") {
      const entry = item as Record<string, unknown>;
      out.push({ code: typeof entry["code"] === "string" ? entry["code"] : "other", text: entry["text"] as string });
    }
  }
  return out;
}

function whyNoReceipt(detail: RunDetailView): string {
  if (detail.abandoned) return "Never finished: nothing happened in this run for over 6 hours, so the agent never reached the stop and nothing was checked. Usually the session was closed first.";
  if (detail.status === "active") return "Still running. Notched checks when the agent stops.";
  if (detail.setup && detail.setup.gate === false) return "This Profile has no final check.";
  const reason = detail.gate?.reasons.join(" ") ?? "";
  if (detail.gate?.lastVerdict === "SKIPPED") {
    if (/did not change|no file-editing tool/i.test(reason)) return "Nothing changed, so there was nothing to check.";
    if (/no checks|no notched\.config\.json|no test or typecheck/i.test(reason)) return "No checks were found, so Notched could not check the work.";
    return reason || "Notched skipped the check.";
  }
  if (detail.gate?.receiptPath) return "The receipt file is missing.";
  if (detail.endReason === "session-ended") return "The session ended before the agent stopped, so Notched never checked.";
  if (detail.endReason === "superseded") return "A new prompt started before Notched checked this one.";
  return "Stopped before Notched could check.";
}

// ------------------------------------------------------------------ one receipt as a report

interface ReportRequirement { id: string; status: string; summary: string; description: string | null }
interface ReportCheck { id: string; status: string; summary: string; command: string | null; durationMs: number | null; evidence: string | null }
interface ReportFinding { requirementId: string; status: string; claimStatus: string | null; reason: string }

async function buildReport(project: Project, detail: RunDetailView, receiptPath: string | null) {
  const library = await listedLibrary();
  const edition = detail.setup?.profile ? editionForSelection(detail.setup.profile, library.entries) : null;
  const base = {
    project: project.path,
    projectName: project.name,
    runId: detail.runId,
    startedAt: detail.startedAt,
    endedAt: detail.endedAt,
    running: detail.status === "active" && !detail.abandoned,
        abandoned: detail.abandoned,
    edition: edition ? { name: edition.editionName, id: edition.editionId } : null,
    gateReasons: detail.gate?.reasons ?? [],
    blocks: detail.gate?.blocks ?? 0,
    setupProblem: detail.setupProblem,
    planProblem: detail.planProblem,
    continuedAt: detail.continuedAt,
    messages: detail.messages,
    // Every receipt of the run: each gate attempt's, and a not-checked one.
    modelCalls: await readRunModelCalls(project.path, [
      ...detail.attempts.map((item) => ({ path: item.receiptPath, attempt: item.attempt })),
      ...(receiptPath && !detail.attempts.some((item) => item.receiptPath === receiptPath) ? [{ path: receiptPath, attempt: null }] : []),
    ]),
  };
  if (!receiptPath) return { ...base, receipt: null, why: whyNoReceipt(detail) };

  const file = await readReceiptFile(project.path, receiptPath);
  let envelope: { receipt?: Record<string, unknown>; integrity?: Record<string, unknown>; attestation?: Record<string, unknown> } = {};
  try {
    envelope = JSON.parse(file.content) as typeof envelope;
  } catch {
    envelope = {};
  }
  const receipt = envelope.receipt ?? {};
  const v2 = file.verification?.format === "2.x";
  const gate = (receipt["gate"] ?? {}) as { verdict?: string; summary?: string };
  const outcome = receipt["outcome"] as { kind?: string; reason?: string } | undefined;
  const descriptions = new Map(detail.requirements.map((item) => [item.id, item.description]));
  const requirements: ReportRequirement[] = asArray(receipt["requirements"]).map((item) => ({
    id: str(item["id"]),
    status: str(item["status"]),
    summary: str(item["summary"]),
    description: descriptions.get(str(item["id"])) ?? (typeof item["claim"] === "string" ? item["claim"] : null),
  }));
  const provenance = new Map<string, Record<string, unknown>>();
  for (const item of asArray(receipt["evidence"])) {
    const prov = item["provenance"];
    if (prov && typeof prov === "object" && typeof (prov as Record<string, unknown>)["checkId"] === "string") provenance.set(str((prov as Record<string, unknown>)["checkId"]), prov as Record<string, unknown>);
  }
  const checks: ReportCheck[] = asArray(receipt["verification"]).map((item) => {
    const prov = provenance.get(str(item["id"]));
    const argv = Array.isArray(prov?.["argv"]) ? (prov["argv"] as unknown[]).map(String).join(" ") : null;
    const refs = Array.isArray(item["evidenceRefs"]) ? (item["evidenceRefs"] as unknown[]).map(String) : [];
    return {
      id: str(item["id"]),
      status: str(item["status"]),
      summary: str(item["summary"]),
      command: argv,
      durationMs: typeof prov?.["durationMs"] === "number" ? prov["durationMs"] : null,
      evidence: refs[0] ?? null,
    };
  });
  const evaluators = asArray(receipt["evaluators"]).map((item) => {
    const result = (item["result"] ?? {}) as Record<string, unknown>;
    const refs = Array.isArray(result["evidenceRefs"]) ? (result["evidenceRefs"] as unknown[]).map(String) : [];
    const summary = str(result["summary"]);
    return { id: str(item["id"]), status: str(result["status"]), summary, required: result["required"] === true, modelJudgment: str(item["id"]).startsWith("supervisor-") || isModelJudgment(summary, refs) };
  });
  const lastReview = detail.finalReview.attempts.at(-1);
  const review = lastReview
    ? {
        status: lastReview.status,
        blockOn: lastReview.blockOn,
        reasons: lastReview.reasons,
        findings: lastReview.findings.map((finding): ReportFinding => ({ requirementId: finding.requirementId, status: finding.status, claimStatus: finding.claimStatus, reason: finding.reason })),
      }
    : null;
  const profile = (receipt["profile"] ?? null) as Record<string, unknown> | null;
  const attestation = envelope.attestation ?? {};
  const signatureCount = file.verification?.signatures ?? 0;
  const signed = v2 ? signatureCount > 0 : typeof attestation["status"] === "string" && attestation["status"] !== "none";
  const valid = file.verification?.valid === true;
  // Receipt 2: show the verdict this version may show (UNKNOWN when a critical part of a newer receipt is beyond it).
  const shownVerdict = v2 ? file.verification?.verdictForReader : gate.verdict;
  return {
    ...base,
    why: outcome?.kind === "not-checked" ? plainNotChecked(outcome.reason ?? "") : null,
    receipt: {
      path: receiptPath,
      schemaVersion: str(receipt["schemaVersion"]),
      verdict: shownVerdict === "PASS" || shownVerdict === "FAIL" || shownVerdict === "UNKNOWN" ? shownVerdict : null,
      gateSummary: gate.summary ?? "",
      notChecked: outcome?.kind === "not-checked",
      requirements,
      checks,
      evaluators,
      review,
      // 2.0 limitations are { code, text }; a 1.x sentence is coded here.
      limitations: codedLimitations(receipt["limitations"]),
      profile: profile ? { id: str(profile["id"]), version: str(profile["version"]), intensityId: str(profile["intensityId"]), packageHash: str(profile["packageHash"]) } : null,
      digest: str((envelope.integrity ?? {})["digest"]),
      signed,
      verification: {
        intact: valid,
        reason: file.verification?.reason ?? "",
        explanation: valid
          ? "It still matches the digest it was written with, so it has not changed by accident. The digest is stored in the same file, so someone who edits the file on purpose could recompute it: this does not rule out deliberate changes. And it never shows the work was correct; it records what Notched saw and checked."
          : `It does not match its digest: ${file.verification?.reason ?? "it could not be checked"} Something in it changed after Notched wrote it, or it could not be read. Do not rely on it.`,
        signature: v2
          ? signed ? `${signatureCount} signature(s), not checked here: Desktop has no signer keys yet. Use \`notched receipt verify --keys\`.` : "Unsigned: a local receipt, not signed by anyone. Only its digest is checked."
          : signed ? `Signed (${str(attestation["status"])}).` : "Unsigned: a local receipt, not signed by anyone. Only its digest is checked.",
      },
    },
  };
}

function asArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null) : [];
}

function str(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}
