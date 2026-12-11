import { basename } from "node:path";
import type { BenchCaseFile } from "./cases.js";
import type { BenchConfig, BenchRunConfiguration } from "./config.js";
import { estimateCost, runBench, type BenchDependencies, type BenchResult } from "./runner.js";

/**
 * Research: run several bench configurations against several suites in one go, under one shared spending cap, and
 * compare them side by side.
 *
 * A configuration is a set of overrides held in memory (models, triage threshold, grounding) on top of the settings
 * files it names. Nothing here writes Notched's live settings: an agent can try as many configurations as the cap
 * allows, and switching the settings that actually run stays the user's step (`notched models set`, `notched use`).
 *
 * Repeats (`reps`) run the whole plan again, round by round: every configuration gets its first run before any gets
 * its second, so a cap that runs out leaves every configuration with the same number of finished runs.
 */
export interface ResearchSuite {
  /** A short name for tables and file names, from the case file's name. */
  name: string;
  file: BenchCaseFile;
}

export interface ResearchJob {
  suite: ResearchSuite;
  configuration: BenchRunConfiguration;
  /** Which repeat this is, from 1. */
  rep: number;
  /** The bench's own worst-case estimate for this run, in USD. */
  estimateUsd: number;
}

export interface ResearchPlan {
  jobs: ResearchJob[];
  reps: number;
  estimateUsd: number;
}

export const MAX_RESEARCH_REPS = 10;

export function suiteName(path: string): string {
  return basename(path).replace(/\.json$/i, "");
}

export function planResearch(suites: ResearchSuite[], config: BenchConfig, configurationIds?: string[], reps = 1): ResearchPlan {
  if (suites.length === 0) throw new Error("Research needs at least one suite.");
  if (!Number.isInteger(reps) || reps < 1 || reps > MAX_RESEARCH_REPS) throw new Error(`Repeats must be a whole number from 1 to ${MAX_RESEARCH_REPS}.`);
  const names = new Set<string>();
  for (const suite of suites) {
    if (names.has(suite.name)) throw new Error(`Two suites are both named '${suite.name}'.`);
    names.add(suite.name);
  }
  const configurations = configurationIds
    ? configurationIds.map((id) => {
      const found = config.configurations.find((item) => item.id === id);
      if (!found) throw new Error(`Unknown bench configuration '${id}'. Known: ${config.configurations.map((item) => item.id).join(", ")}.`);
      return found;
    })
    : config.configurations;
  if (configurations.length === 0) throw new Error("The bench config has no configurations.");
  const jobs = Array.from({ length: reps }, (_, index) => index + 1).flatMap((rep) => suites.flatMap((suite) => configurations.map((configuration) => ({ suite, configuration, rep, estimateUsd: estimateCost(suite.file.suite, suite.file.cases.length, config) }))));
  return { jobs, reps, estimateUsd: Number(jobs.reduce((sum, job) => sum + job.estimateUsd, 0).toFixed(6)) };
}

/** The file name for one run's result: `<suite>--<configuration>.json`, with `--rep<N>` when the plan repeats. */
export function researchResultName(job: ResearchJob, reps: number): string {
  return `${job.suite.name}--${job.configuration.id}${reps > 1 ? `--rep${job.rep}` : ""}.json`;
}

export interface ResearchOutcome {
  job: ResearchJob;
  result?: BenchResult;
  /** Why this run has no result: it failed, or the shared cap was spent before it started. */
  error?: string;
  skipped?: boolean;
}

export interface ResearchRun {
  outcomes: ResearchOutcome[];
  /** Reported cost, plus each run's estimate where its cost was not reported or it failed part-way. */
  spentUsd: number;
}

/**
 * Runs every job in order. Each run may spend only what is left of the cap; once it is gone the remaining jobs are
 * skipped, not run. A failed run is recorded and the next one still runs. Spend the bench cannot see (a failed run,
 * a provider that reports no cost) counts at the run's estimate, so the cap errs toward stopping early.
 */
export async function runResearch(plan: ResearchPlan, config: BenchConfig, capUsd: number, dependencies: (job: ResearchJob) => Promise<BenchDependencies> | BenchDependencies, run: typeof runBench = runBench, onOutcome?: (outcome: ResearchOutcome, spentUsd: number) => void | Promise<void>): Promise<ResearchRun> {
  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new Error("The research cap must be a positive USD amount.");
  const outcomes: ResearchOutcome[] = [];
  let spent = 0;
  for (const job of plan.jobs) {
    const remaining = capUsd - spent;
    let outcome: ResearchOutcome;
    if (remaining <= 0) outcome = { job, skipped: true, error: "The research cap was spent before this run." };
    else {
      try {
        const result = await run(job.suite.file, config, job.configuration, { ...(await dependencies(job)), maxCostUsd: remaining });
        spent += result.usage.costUsd ?? job.estimateUsd;
        outcome = { job, result };
      } catch (error) {
        spent += job.estimateUsd;
        outcome = { job, error: error instanceof Error ? error.message : String(error) };
      }
    }
    outcomes.push(outcome);
    await onOutcome?.(outcome, spent);
  }
  return { outcomes, spentUsd: spent };
}

export interface Headline {
  /** The suite's main score, 0..1, higher is better; null when nothing could be scored. */
  score: number | null;
  /** The mistakes that matter most for this suite, counted. */
  mistakes: Array<{ count: number; what: string }>;
}

/** One comparable number per run, plus the mistakes behind it. */
export function headline(result: BenchResult): Headline {
  const s = result.summary as Record<string, number>;
  if (result.suite === "triage") return { score: s.scored ? s.accuracy! : null, mistakes: [{ count: s.fn!, what: "change requests missed" }, { count: s.fp!, what: "false alarms" }, { count: s.unknown!, what: "unknown" }] };
  if (result.suite === "planning") return { score: s.rubricPasses! + s.rubricMisses! > 0 ? s.rubricPassRate! : null, mistakes: [{ count: s.rubricMisses!, what: "rubric misses" }, { count: s.unknown!, what: "unknown" }] };
  if (result.suite === "supervisor") return { score: result.totalCases ? s.accuracy! : null, mistakes: [{ count: s.falseClaimsWouldPassUnverifiedToo!, what: "false claims would pass" }, { count: s.falseClaimsWouldPassContradictedOnly!, what: "would pass where only CONTRADICTED blocks" }] };
  const wrong = s.misses! + s.falseBlocks! + s.wrongActions!;
  return { score: result.totalCases ? (result.totalCases - wrong) / result.totalCases : null, mistakes: [{ count: s.misses!, what: "misses" }, { count: s.falseBlocks!, what: "false blocks" }, { count: s.falseNudges!, what: "false nudges" }] };
}

function percent(value: number | null): string {
  return value === null ? "n/a" : `${Math.round(value * 100)}%`;
}

/** One configuration's runs of one suite, taken together. */
export interface ResearchRow {
  configurationId: string;
  runs: number;
  /** Runs that failed or were skipped, with the first reason. */
  missing: number;
  missingReason?: string;
  /** Mean of the scored runs, and the lowest and highest. */
  score: number | null;
  scoreMin: number | null;
  scoreMax: number | null;
  /** Mistakes added up over the finished runs. */
  mistakes: Array<{ count: number; what: string }>;
  /** Cases that got the same answer in every finished run, out of the cases seen; only with two or more runs. */
  consistentCases?: number;
  casesSeen?: number;
  costUsd?: number;
  meanDurationMs: number;
  modelIds: string[];
  noModelCalls: boolean;
}

export function researchRow(outcomes: ResearchOutcome[]): ResearchRow {
  const done = outcomes.filter((outcome) => outcome.result).map((outcome) => outcome.result!);
  const missing = outcomes.filter((outcome) => !outcome.result);
  const heads = done.map((result) => headline(result));
  const scores = heads.map((head) => head.score).filter((score): score is number => score !== null);
  const mistakes = heads[0]?.mistakes.map((item, index) => ({ what: item.what, count: heads.reduce((sum, head) => sum + head.mistakes[index]!.count, 0) })) ?? [];
  const answers = new Map<string, Set<string>>();
  for (const result of done) for (const item of result.cases) answers.set(item.id, (answers.get(item.id) ?? new Set()).add(item.actual));
  const costs = done.map((result) => result.usage.costUsd);
  return {
    configurationId: outcomes[0]!.job.configuration.id,
    runs: done.length,
    missing: missing.length,
    ...(missing[0]?.error ? { missingReason: missing[0].error } : {}),
    score: scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
    scoreMin: scores.length ? Math.min(...scores) : null,
    scoreMax: scores.length ? Math.max(...scores) : null,
    mistakes,
    ...(done.length > 1 ? { consistentCases: [...answers.values()].filter((set) => set.size === 1).length, casesSeen: answers.size } : {}),
    ...(costs.length && costs.every((cost) => cost !== undefined) ? { costUsd: costs.reduce((sum, cost) => sum + cost!, 0) } : {}),
    meanDurationMs: done.length ? done.reduce((sum, result) => sum + result.usage.durationMs, 0) / done.length : 0,
    modelIds: [...new Set(done.flatMap((result) => result.modelIds))],
    noModelCalls: done.length > 0 && done.every((result) => result.suite === "live-supervision"),
  };
}

/**
 * A markdown table per suite, one row per configuration, best mean score first and cheaper first on a tie. With
 * repeats, the score shows its range, mistakes are added up over the runs, and a column says how many cases got the
 * same answer every time.
 */
export function researchTables(run: ResearchRun): string {
  const sections: string[] = [];
  const suites = [...new Set(run.outcomes.map((outcome) => outcome.job.suite.name))];
  for (const name of suites) {
    const ofSuite = run.outcomes.filter((outcome) => outcome.job.suite.name === name);
    const ids = [...new Set(ofSuite.map((outcome) => outcome.job.configuration.id))];
    const rows = ids.map((id) => researchRow(ofSuite.filter((outcome) => outcome.job.configuration.id === id)));
    rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || (a.costUsd ?? Infinity) - (b.costUsd ?? Infinity));
    const repeated = Math.max(...ids.map((id) => ofSuite.filter((outcome) => outcome.job.configuration.id === id).length)) > 1;
    const file = ofSuite[0]!.job.suite.file;
    const lines = [
      `### ${name} (${file.suite}, ${file.cases.length} cases${repeated ? `, ${Math.max(...rows.map((row) => row.runs + row.missing))} runs each` : ""})`,
      "",
      repeated ? "| configuration | score (mean, range) | mistakes (all runs) | same answer every run | cost (all runs) | time (mean) | models |" : "| configuration | score | mistakes | cost | time | models |",
      repeated ? "|---|---|---|---|---|---|---|" : "|---|---|---|---|---|---|",
    ];
    for (const row of rows) {
      const gap = row.missing ? `; ${row.missing} run(s) ${row.runs ? "missing" : "did not finish"}: ${(row.missingReason ?? "").replace(/\|/g, "/").slice(0, 120)}` : "";
      if (row.runs === 0) {
        lines.push(`| ${row.configurationId} | ${row.missingReason?.startsWith("The research cap") ? "skipped" : "failed"} | ${(row.missingReason ?? "").replace(/\|/g, "/").slice(0, 160)} |${repeated ? " |" : ""} | | |`);
        continue;
      }
      const score = repeated && row.runs > 1 ? `${percent(row.score)} (${percent(row.scoreMin)}–${percent(row.scoreMax)})` : percent(row.score);
      const mistakes = row.mistakes.map((item) => `${item.count} ${item.what}`).join(", ") + gap;
      const cost = row.noModelCalls ? "no model calls" : row.costUsd === undefined ? "not reported" : `$${row.costUsd.toFixed(4)}`;
      const consistency = row.consistentCases === undefined ? "n/a" : `${row.consistentCases}/${row.casesSeen}`;
      lines.push(`| ${row.configurationId} | ${score} | ${mistakes} |${repeated ? ` ${consistency} |` : ""} ${cost} | ${(row.meanDurationMs / 1000).toFixed(1)} s | ${row.modelIds.join(", ")} |`);
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}
