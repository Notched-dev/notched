import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { readSeenProjects } from "@notched/home";
import { readEditionSummary, type EditionSummary } from "./editions.js";
import { feedbackSummary, readFeedback } from "./feedback.js";
import { findProjectRoot, loadLiveRuns } from "./liveRuns.js";
import type { ScreenRoutes } from "./routes.js";
import { readRunDetail, resolveStateDir } from "./runDetail.js";
import { readRunSummaries, readUsageReport, type RunSummaryView, type UsagePeriod } from "./usage.js";

/**
 * Overview: how Notched is working for you, across every project where it ran on this machine.
 * GET /api/home?period=today|7d|30d|all (default 7d).
 *
 * Every number comes from records Notched wrote (runs, receipts, Council and Supervisor records, events, your own
 * feedback). A source that cannot be read is named in `notes`; nothing is estimated in its place.
 */
export type HomePeriod = "today" | "7d" | "30d" | "all";
export const HOME_PERIODS: readonly HomePeriod[] = ["today", "7d", "30d", "all"];

/** Bounds, so the screen stays fast on machines with long histories. */
const MAX_PROJECTS = 50;
const MAX_DETAIL_READS_PER_PROJECT = 60;
const MAX_COUNCIL_READS_PER_PROJECT = 400;
const MAX_CAUGHT_ITEMS = 25;

export interface CaughtItem {
  project: string;
  projectName: string;
  runId: string;
  when: string;
  what: string;
  /** Blocked attempts this item stands for (a run's Stop gate can block more than once). */
  attempts: number;
  kind: "stop-blocked" | "action-blocked";
}

export interface HomeReport {
  period: HomePeriod;
  periodLabel: string;
  windowStart: string | null;
  generatedAt: string;
  edition: { state: EditionSummary["state"]; editionName: string | null; source: EditionSummary["source"]; where: string | null };
  totals: { tasks: number; checked: number; passed: number; failed: number; notSure: number; notChecked: number };
  caught: { count: number; items: CaughtItem[] };
  feedback: { answered: number; wrong: number } | null;
  cost: { userPaidUsd: number | null; callsWithCost: number; callsWithoutCost: number; councilMedianSeconds: number | null; councilRuns: number };
  projects: Array<{ name: string; path: string; lastRunAt: string | null; editionName: string | null; source: EditionSummary["source"]; lastVerdict: string | null }>;
  notes: string[];
}

/** Live Supervisor rules that block, in plain words (nudges are not counted as caught problems). */
const BLOCK_RULE_WORDS: Record<string, string> = {
  "notched-state": "tried to change Notched's own records or settings",
  "skip-verification": "tried to skip verification hooks",
  "check-changed": "tried to change what Notched checks",
};

export const homeRoutes: ScreenRoutes = async (url, method, _request, response, helpers) => {
  if (url.pathname !== "/api/home") return false;
  if (method !== "GET") helpers.fail(405, "Method not allowed.");
  const requested = url.searchParams.get("period") ?? "7d";
  if (!HOME_PERIODS.includes(requested as HomePeriod)) helpers.fail(400, "period must be today, 7d, 30d, or all.");
  helpers.sendJson(response, 200, await readHome(helpers.projectRoot, requested as HomePeriod));
  return true;
};

export function homeWindow(period: HomePeriod, now: Date): { start: Date | null; label: string } {
  if (period === "all") return { start: null, label: "All recorded runs" };
  if (period === "7d") return { start: new Date(now.getTime() - 7 * 86_400_000), label: "Last 7 days" };
  if (period === "30d") return { start: new Date(now.getTime() - 30 * 86_400_000), label: "Last 30 days" };
  const start = new Date(now.getTime());
  start.setHours(0, 0, 0, 0);
  return { start, label: "Today" };
}

export async function readHome(desktopProjectRoot: string, period: HomePeriod, now = new Date()): Promise<HomeReport> {
  const window = homeWindow(period, now);
  const startMs = window.start ? window.start.getTime() : null;
  const inWindow = (iso: string | null | undefined) => {
    if (!iso) return false;
    const time = Date.parse(iso);
    return Number.isFinite(time) && (startMs === null || time >= startMs);
  };
  const notes: string[] = [];

  const editionSummary = await readEditionSummary(desktopProjectRoot).catch((error: unknown) => {
    notes.push(`The Profile in use could not be read: ${message(error)}`);
    return null;
  });

  // Every project where Notched ran, plus the one Desktop was opened in.
  const seen = await readSeenProjects().catch((error: unknown) => {
    notes.push(`The list of projects could not be read: ${message(error)}`);
    return [];
  });
  const roots = new Map<string, { path: string; lastRunAt: string | null }>();
  for (const item of seen) roots.set(key(item.path), { path: item.path, lastRunAt: item.lastRunAt });
  if (!roots.has(key(desktopProjectRoot)) && existsSync(join(desktopProjectRoot, ".notched", "claude-code"))) {
    roots.set(key(desktopProjectRoot), { path: desktopProjectRoot, lastRunAt: null });
  }
  let projects = [...roots.values()].filter((item) => existsSync(item.path));
  if (projects.length > MAX_PROJECTS) {
    notes.push(`Only the ${MAX_PROJECTS} most recent projects are counted.`);
    projects = projects.sort((a, b) => (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? "")).slice(0, MAX_PROJECTS);
  }

  const totals = { tasks: 0, checked: 0, passed: 0, failed: 0, notSure: 0, notChecked: 0 };
  const caughtItems: CaughtItem[] = [];
  let caughtCount = 0;
  let answered = 0;
  let wrong = 0;
  let userPaid: number | null = null;
  let callsWithCost = 0;
  let callsWithoutCost = 0;
  const councilSeconds: number[] = [];
  const projectRows: HomeReport["projects"] = [];

  // Each project's runs and usage are read up front, every project at once; the loop below only adds them up.
  const usagePeriod: UsagePeriod = period === "today" || period === "7d" ? period : "all";
  const settle = <T>(promise: Promise<T>) => promise.then((value) => ({ value }), (error: unknown) => ({ error }));
  const reads = await Promise.all(projects.map((project) => Promise.all([settle(readRunSummaries(project.path)), settle(readUsageReport(project.path, usagePeriod, now))])));

  for (const [projectIndex, project] of projects.entries()) {
    const name = basename(project.path) || project.path;
    const [summaryRead, usageRead] = reads[projectIndex]!;
    let runs: RunSummaryView[] = [];
    try {
      if ("error" in summaryRead) throw summaryRead.error;
      const read = summaryRead.value;
      runs = read.runs;
      if (read.invalid.length) notes.push(`${name}: ${read.invalid.length} run record(s) could not be read and are left out.`);
    } catch (error) {
      notes.push(`${name}: runs could not be read (${message(error)}).`);
    }
    const periodRuns = runs.filter((run) => inWindow(run.startedAt));

    // Results.
    for (const run of periodRuns) {
      totals.tasks += 1;
      const gated = run.receiptPath !== null && (run.gateVerdict === "PASS" || run.gateVerdict === "FAIL" || run.gateVerdict === "UNKNOWN");
      if (!gated) {
        totals.notChecked += 1;
        continue;
      }
      totals.checked += 1;
      if (run.gateVerdict === "PASS") totals.passed += 1;
      else if (run.gateVerdict === "FAIL") totals.failed += 1;
      else totals.notSure += 1;
    }

    // Money and failing checks come from the usage report, which applies the billing rules (own key vs hosted).
    let usage: Awaited<ReturnType<typeof readUsageReport>> | null = null;
    if ("error" in usageRead) notes.push(`${name}: usage could not be read (${message(usageRead.error)}).`);
    else usage = usageRead.value;
    const failingByRun = new Map<string, string[]>();
    if (usage && usage.available) {
      for (const check of usage.gate.failingChecks) {
        for (const runId of check.runIds) failingByRun.set(runId, [...(failingByRun.get(runId) ?? []), check.checkId]);
      }
      if (period === "30d") {
        // The usage report keeps whole UTC days; count the days that fall in the window.
        const firstDay = window.start ? window.start.toISOString().slice(0, 10) : "";
        for (const bucket of usage.timeline) {
          if (bucket.key < firstDay) continue;
          if (bucket.reportedCostUsd !== null && bucket.reportedCostUsd > 0) userPaid = (userPaid ?? 0) + bucket.reportedCostUsd;
          callsWithoutCost += bucket.unreportedCalls;
          callsWithCost += Math.max(0, bucket.calls - bucket.unreportedCalls - bucket.hostedCalls - bucket.unknownBillingCalls);
        }
      } else {
        const paid = usage.money.userPaid;
        if (paid.reportedCostUsd !== null) userPaid = (userPaid ?? 0) + paid.reportedCostUsd;
        callsWithCost += paid.callsWithReportedCost;
        callsWithoutCost += paid.callsWithoutReportedCost;
      }
    } else if (usage && !usage.available && usage.reason) {
      notes.push(`${name}: ${usage.reason}`);
    }

    // Problems caught before the agent could finish: each blocked stop attempt.
    const blockedRuns = periodRuns.filter((run) => (run.blocks ?? 0) > 0);
    if (blockedRuns.length > MAX_DETAIL_READS_PER_PROJECT) notes.push(`${name}: only the ${MAX_DETAIL_READS_PER_PROJECT} most recent blocked runs are described.`);
    for (const run of blockedRuns) {
      caughtCount += run.blocks ?? 0;
    }
    for (const run of blockedRuns.slice(0, MAX_DETAIL_READS_PER_PROJECT)) {
      let what = "The agent was stopped before it could finish.";
      try {
        const detail = await readRunDetail(project.path, run.runId);
        what = describeBlock(detail, failingByRun.get(run.runId) ?? []);
      } catch (error) {
        notes.push(`${name}: run ${run.runId.slice(0, 8)} could not be described (${message(error)}).`);
      }
      caughtItems.push({ project: project.path, projectName: name, runId: run.runId, when: run.endedAt ?? run.startedAt, what, attempts: run.blocks ?? 0, kind: "stop-blocked" });
    }

    // Live Supervisor blocks: an action stopped before it ran.
    try {
      const root = await findProjectRoot(project.path);
      if (key(root) === key(project.path)) {
        const live = await loadLiveRuns(project.path);
        for (const session of live.sessions) {
          for (const liveRun of session.runs) {
            for (const event of liveRun.events) {
              if (event.supervisor?.action !== "block" || !inWindow(event.receivedAt)) continue;
              caughtCount += 1;
              const words = BLOCK_RULE_WORDS[event.supervisor.rule] ?? "tried an action Supervisor does not allow";
              caughtItems.push({ project: project.path, projectName: name, runId: liveRun.runId, when: event.receivedAt, what: `Supervisor stopped an action: the agent ${words}.`, attempts: 1, kind: "action-blocked" });
            }
          }
        }
      }
    } catch (error) {
      notes.push(`${name}: live events could not be read (${message(error)}).`);
    }

    // Your answers to "was Notched right?".
    try {
      const read = await readFeedback(project.path);
      const summary = feedbackSummary(read.answers, startMs);
      answered += summary.answered;
      wrong += summary.wrong;
    } catch (error) {
      notes.push(`${name}: your feedback could not be read (${message(error)}).`);
    }

    // Council's time per prompt, from its own records.
    try {
      const stateDir = await resolveStateDir(project.path);
      for (const run of periodRuns.slice(0, MAX_COUNCIL_READS_PER_PROJECT)) {
        const text = await readFile(join(stateDir, "council", `${run.runId}.json`), "utf8").catch(() => undefined);
        if (text === undefined) continue;
        try {
          const record = JSON.parse(text) as { status?: unknown; calls?: unknown; totals?: { durationMs?: unknown } };
          const duration = record.totals?.durationMs;
          // A Council that never called a model (no key, or skipped) did not plan: its few milliseconds are not planning time.
          const planned = Array.isArray(record.calls) && record.calls.length > 0;
          if (planned && typeof duration === "number" && Number.isFinite(duration) && duration >= 0) councilSeconds.push(duration / 1000);
        } catch {
          // An unreadable Council record is simply not counted.
        }
      }
    } catch {
      // No Notched records in this project yet.
    }

    const projectEdition = await readEditionSummary(project.path).catch(() => null);
    projectRows.push({
      name,
      path: project.path,
      lastRunAt: runs[0]?.startedAt ?? project.lastRunAt,
      editionName: projectEdition?.state === "ok" ? projectEdition.editionName : null,
      source: projectEdition?.source ?? null,
      lastVerdict: runs[0]?.gateVerdict ?? null,
    });
  }

  caughtItems.sort((a, b) => b.when.localeCompare(a.when));
  projectRows.sort((a, b) => (b.lastRunAt ?? "").localeCompare(a.lastRunAt ?? ""));
  if (period === "30d") notes.push("For the last 30 days, model cost is counted by whole UTC days.");

  return {
    period,
    periodLabel: window.label,
    windowStart: window.start ? window.start.toISOString() : null,
    generatedAt: now.toISOString(),
    edition: {
      state: editionSummary?.state ?? "none",
      editionName: editionSummary?.editionName ?? null,
      source: editionSummary?.source ?? null,
      where: editionSummary?.where ?? null,
    },
    totals,
    caught: { count: caughtCount, items: caughtItems.slice(0, MAX_CAUGHT_ITEMS) },
    feedback: answered > 0 ? { answered, wrong } : null,
    cost: {
      userPaidUsd: userPaid === null ? null : Number(userPaid.toFixed(6)),
      callsWithCost,
      callsWithoutCost,
      councilMedianSeconds: median(councilSeconds),
      councilRuns: councilSeconds.length,
    },
    projects: projectRows,
    notes,
  };
}

function describeBlock(detail: Awaited<ReturnType<typeof readRunDetail>>, failingChecks: string[]): string {
  const parts: string[] = [];
  const checks = [...new Set([...failingChecks, ...(detail.receipt?.checks ?? []).filter((check) => check.status !== "PASS").map((check) => check.id)])];
  if (checks.length) parts.push(`checks failed (${checks.join(", ")})`);
  const findings = detail.finalReview.attempts.flatMap((attempt) => attempt.findings);
  const contradicted = findings.filter((finding) => finding.status === "CONTRADICTED").length;
  const unverified = findings.filter((finding) => finding.status === "UNVERIFIED").length;
  if (contradicted) parts.push(`${contradicted} claim${contradicted === 1 ? "" : "s"} contradicted by the evidence`);
  if (unverified && detail.finalReview.attempts.some((attempt) => attempt.blockOn === "unverified")) parts.push(`${unverified} claim${unverified === 1 ? "" : "s"} not backed by evidence`);
  const unaccounted = detail.reportRows.filter((row) => row.status !== "PASS" && row.status !== "OUT_OF_SCOPE").length;
  if (!parts.length && detail.requirements.length && (detail.report.state !== "ok" || unaccounted > 0)) parts.push("to-dos not accounted for");
  if (!parts.length) return "The agent was stopped before it could finish.";
  const text = parts.join("; ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return Number(value.toFixed(1));
}

function key(path: string): string {
  const value = resolve(path).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
