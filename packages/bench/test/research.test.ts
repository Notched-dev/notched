import test from "node:test";
import assert from "node:assert/strict";
import type { BenchCaseFile } from "../src/cases.js";
import { validateBenchConfig, type BenchConfig } from "../src/config.js";
import { headline, planResearch, researchResultName, researchRow, researchTables, runResearch, suiteName } from "../src/research.js";
import type { BenchResult, runBench } from "../src/runner.js";

const config = validateBenchConfig({
  schemaVersion: "notched.bench-config/1", maxCostUsd: 0.5,
  estimate: { inputTokensPerCall: 1000, outputTokensPerCall: 200, openrouterInputUsdPerMillion: 0.25, openrouterOutputUsdPerMillion: 1.5, unreportedUsdPerThousandTokens: 0.0001 },
  configurations: ["cheap", "strong"].map((id) => ({ id, councilConfigFile: "notched.council.json", supervisorConfigFile: "notched.supervisor.json", supervisorModel: `vendor/${id}`, planningJudgeModel: "vendor/judge", triageProvider: "auto", grounding: "off" })),
}).config as BenchConfig;

const supervisorSuite: BenchCaseFile = { schemaVersion: "notched.bench/1", suite: "supervisor", cases: [] };
const triageSuite: BenchCaseFile = { schemaVersion: "notched.bench/1", suite: "triage", cases: [{ id: "t1", prompt: "Fix it", changeRequested: true }] };

function result(suite: BenchResult["suite"], configurationId: string, summary: Record<string, unknown>, costUsd?: number): BenchResult {
  return { schemaVersion: "notched.bench-results/1", suite, configurationId, modelIds: [`vendor/${configurationId}`], startedAt: "", completedAt: "", totalCases: 4, summary, cases: [], usage: { inputTokens: 1, outputTokens: 1, ...(costUsd !== undefined ? { costUsd } : {}), durationMs: 1500 } };
}

test("research plans every suite against every configuration, or the ones named", () => {
  const suites = [{ name: "supervisor", file: supervisorSuite }, { name: "triage", file: triageSuite }];
  const plan = planResearch(suites, config);
  assert.deepEqual(plan.jobs.map((job) => `${job.suite.name}/${job.configuration.id}`), ["supervisor/cheap", "supervisor/strong", "triage/cheap", "triage/strong"]);
  assert.ok(plan.estimateUsd > 0);
  assert.deepEqual(planResearch(suites, config, ["strong"]).jobs.map((job) => job.configuration.id), ["strong", "strong"]);
  assert.throws(() => planResearch(suites, config, ["missing"]), /Unknown bench configuration 'missing'. Known: cheap, strong/);
  assert.throws(() => planResearch([suites[0]!, suites[0]!], config), /both named 'supervisor'/);
  assert.equal(suiteName("packages/bench/cases/triage.json"), "triage");
});

test("research shares one cap: each run gets what is left, failures and unreported cost count at the estimate, and the rest is skipped", async () => {
  const plan = planResearch([{ name: "triage", file: triageSuite }], config);
  const triple = { jobs: [...plan.jobs, { ...plan.jobs[0]! }], reps: 1, estimateUsd: plan.estimateUsd };
  const caps: number[] = [];
  const fake = (async (_file, _config, selected, dependencies) => {
    caps.push(dependencies.maxCostUsd!);
    if (caps.length === 1) return result("triage", selected.id, {}, 0.03);
    throw new Error("provider down");
  }) as typeof runBench;
  const run = await runResearch(triple, config, 0.031, () => ({ projectRoot: "." }), fake);
  assert.equal(caps.length, 2, "the third run never starts once the cap is gone");
  assert.ok(Math.abs(caps[1]! - 0.001) < 1e-9, "the second run may spend only what is left");
  assert.equal(run.outcomes[1]!.error, "provider down");
  assert.equal(run.outcomes[2]!.skipped, true);
  assert.ok(run.spentUsd >= 0.03 + plan.jobs[0]!.estimateUsd - 1e-9, "a failed run counts at its estimate");
  await assert.rejects(runResearch(plan, config, 0, () => ({ projectRoot: "." }), fake), /positive USD/);
});

test("research tables put the best score first and the cheaper one first on a tie, and name the mistakes", async () => {
  const plan = planResearch([{ name: "supervisor", file: supervisorSuite }], config);
  const summaries: Record<string, Record<string, unknown>> = { cheap: { accuracy: 0.75, falseClaimsWouldPassUnverifiedToo: 1, falseClaimsWouldPassContradictedOnly: 2 }, strong: { accuracy: 0.75, falseClaimsWouldPassUnverifiedToo: 0, falseClaimsWouldPassContradictedOnly: 0 } };
  const fake = (async (_file, _config, selected) => result("supervisor", selected.id, summaries[selected.id]!, selected.id === "cheap" ? 0.001 : 0.01)) as typeof runBench;
  const table = researchTables(await runResearch(plan, config, 1, () => ({ projectRoot: "." }), fake));
  const rows = table.split("\n").filter((line) => line.startsWith("| cheap") || line.startsWith("| strong"));
  assert.match(rows[0]!, /^\| cheap \| 75% \| 1 false claims would pass, 2 would pass where only CONTRADICTED blocks \| \$0\.0010 \| 1\.5 s \| vendor\/cheap \|$/);
  assert.match(rows[1]!, /^\| strong /);
  assert.match(table, /### supervisor \(supervisor, 0 cases\)/);
  assert.deepEqual(headline(result("triage", "x", { scored: 0, accuracy: 0, fn: 0, fp: 0, unknown: 4 })).score, null, "nothing scored is not 0%");
  assert.equal(headline(result("live-supervision", "x", { misses: 1, falseBlocks: 0, wrongActions: 0, falseNudges: 2 })).score, 0.75);
});

test("repeats run round by round, scale the estimate, and name each run's file", () => {
  const suites = [{ name: "triage", file: triageSuite }];
  const plan = planResearch(suites, config, undefined, 3);
  assert.deepEqual(plan.jobs.map((job) => `${job.configuration.id}#${job.rep}`), ["cheap#1", "strong#1", "cheap#2", "strong#2", "cheap#3", "strong#3"], "every configuration's first run comes before any second run");
  assert.ok(Math.abs(plan.estimateUsd - 3 * planResearch(suites, config).estimateUsd) < 1e-9);
  assert.equal(researchResultName(plan.jobs[3]!, 3), "triage--strong--rep2.json");
  assert.equal(researchResultName(plan.jobs[0]!, 1), "triage--cheap.json", "a single run keeps the plain name");
  for (const bad of [0, 1.5, 11, Number.NaN]) assert.throws(() => planResearch(suites, config, undefined, bad), /from 1 to 10/);
});

test("with repeats, a row shows the mean and range, mistakes over all runs, and the cases answered the same every time", async () => {
  const plan = planResearch([{ name: "supervisor", file: supervisorSuite }], config, ["cheap"], 3);
  let call = 0;
  const fake = (async (_file, _config, selected) => {
    call += 1;
    if (call === 3) throw new Error("provider down");
    const base = result("supervisor", selected.id, { accuracy: call === 1 ? 1 : 0.5, falseClaimsWouldPassUnverifiedToo: call - 1, falseClaimsWouldPassContradictedOnly: call }, 0.002);
    return { ...base, cases: [{ id: "a", expected: "SUPPORTED", actual: "SUPPORTED", usage: base.usage }, { id: "b", expected: "CONTRADICTED", actual: call === 1 ? "CONTRADICTED" : "UNVERIFIED", usage: base.usage }] };
  }) as typeof runBench;
  const run = await runResearch(plan, config, 1, () => ({ projectRoot: "." }), fake);
  const row = researchRow(run.outcomes);
  assert.deepEqual({ runs: row.runs, missing: row.missing, score: row.score, min: row.scoreMin, max: row.scoreMax, consistent: row.consistentCases, seen: row.casesSeen, cost: row.costUsd }, { runs: 2, missing: 1, score: 0.75, min: 0.5, max: 1, consistent: 1, seen: 2, cost: 0.004 });
  assert.deepEqual(row.mistakes.map((item) => item.count), [1, 3], "added up over the finished runs");
  const table = researchTables(run);
  assert.match(table, /### supervisor \(supervisor, 0 cases, 3 runs each\)/);
  assert.match(table, /\| cheap \| 75% \(50%–100%\) \| 1 false claims would pass, 3 would pass where only CONTRADICTED blocks; 1 run\(s\) missing: provider down \| 1\/2 \| \$0\.0040 \| 1\.5 s \| vendor\/cheap \|/);
});
