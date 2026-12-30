import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCases } from "../src/cases.js";
import { validateBenchConfig } from "../src/config.js";
import { createBudgetedProvider, estimateCost, writeBenchResults, type BenchResult } from "../src/runner.js";
import { binaryScore, calibrationBins, liveSummary, supervisorPolicyScore, triageThresholds } from "../src/scorers.js";

const benchConfig = { schemaVersion: "notched.bench-config/1", maxCostUsd: 0.5, estimate: { inputTokensPerCall: 1000, outputTokensPerCall: 200, openrouterInputUsdPerMillion: 0.25, openrouterOutputUsdPerMillion: 1.5, unreportedUsdPerThousandTokens: 0.0001 }, configurations: [{ id: "default", councilConfigFile: "notched.council.json", supervisorConfigFile: "notched.supervisor.json", planningJudgeModel: "test/model", triageProvider: "auto", grounding: "off" }] };

test("case validator accepts versioned suites and rejects malformed data", () => {
  assert.equal(validateCases({ schemaVersion: "notched.bench/1", suite: "triage", cases: [{ id: "case-a", prompt: "Do work", changeRequested: true }] }).errors.length, 0);
  assert.ok(validateCases({ schemaVersion: "wrong", suite: "triage", cases: [] }).errors.length > 0);
  assert.ok(validateCases({ schemaVersion: "notched.bench/1", suite: "triage", unexpected: true, cases: [{ id: "case-a", prompt: "Do work", changeRequested: true }] }).errors.length > 0);
});

test("bench config validates and estimated cost is deterministic", () => {
  const validated = validateBenchConfig(benchConfig);
  assert.equal(validated.errors.length, 0);
  assert.equal(estimateCost("triage", 10, validated.config!), 0.0275);
  assert.ok(validateBenchConfig({ ...benchConfig, maxCostUsd: -1 }).errors.length > 0);
});

test("cost cap blocks the next provider call after reserved spend reaches the limit", async () => {
  let count = 0;
  const base = { id: "fake", async complete() { count++; return { answer: "{}", modelId: "fake", providerId: "fake", usage: { inputTokens: 1000, outputTokens: 0, costUsd: 0.01 } }; } };
  const guarded = createBudgetedProvider(base, 0.01, validateBenchConfig(benchConfig).config!.estimate);
  const input = { model: "fake", messages: [{ role: "user" as const, content: "safe" }], maxOutputTokens: 10, timeoutMs: 100 };
  await guarded.provider.complete(input);
  await assert.rejects(guarded.provider.complete(input), /cost cap reached/);
  assert.equal(count, 1);
});

test("triage scorer reports confusion, calibration, and skip rates", () => {
  assert.deepEqual(binaryScore([true, false], [true, true]), { tp: 1, fp: 1, tn: 0, fn: 0, accuracy: 0.5, precision: 0.5, recall: 1 });
  assert.equal(calibrationBins([{ probability: 0.8, actual: true }], 2)[1]!.cases, 1);
  assert.equal(triageThresholds([0.1], [0.85])[0]!.skipped, 1);
  assert.equal(triageThresholds([null], [0.85])[0]!.skipRate, null);
});

test("live and Supervisor scorers separate false actions, misses, and policy outcomes", () => {
  const live = liveSummary([{ expected: "allow", actual: "nudge", expectedRule: "loop", actualRule: "loop" }, { expected: "block", actual: "allow", expectedRule: "protect" }], 10);
  assert.equal(live.falseNudges, 1);
  assert.equal(live.misses, 1);
  assert.equal(live.falseNudgesPer100Events, 10);
  const policy = supervisorPolicyScore([{ expected: "CONTRADICTED", actual: "UNVERIFIED" }, { expected: "SUPPORTED", actual: "SUPPORTED" }]);
  assert.equal(policy.falseClaimsWouldPassContradictedOnly, 1);
  assert.equal(policy.falseClaimsWouldPassUnverifiedToo, 0);
});

test("results writer projects only safe output fields and never writes keys or prompts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "notched-bench-"));
  try {
    const path = join(dir, "results.json");
    const result = { schemaVersion: "notched.bench-results/1", suite: "triage", configurationId: "default", modelIds: ["safe/model"], startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:00:01.000Z", totalCases: 1, summary: { accuracy: 1 }, cases: [{ id: "case-a", expected: "true", actual: "true", correct: true, usage: { inputTokens: 2, outputTokens: 1, costUsd: 0.001, durationMs: 10 }, prompt: "PRIVATE PROMPT", apiKey: "SECRET" }], usage: { inputTokens: 2, outputTokens: 1, costUsd: 0.001, durationMs: 10 }, apiKey: "SECRET" } as unknown as BenchResult;
    await writeBenchResults(path, result);
    const content = await readFile(path, "utf8");
    assert.ok(!content.includes("SECRET"));
    assert.ok(!content.includes("PRIVATE PROMPT"));
    assert.ok(!content.includes("apiKey"));
    assert.ok(content.includes("case-a"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a Supervisor case can accept a second defensible label, and SUPPORTED there is not a false claim", async () => {
  const { loadCases } = await import("../src/cases.js");
  const suite = await loadCases(new URL("../cases/supervisor.json", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
  assert.ok(suite.cases.some((item) => "alsoAccept" in item), "the shipped suite uses alsoAccept and still validates");
  const base = { id: "c", requirements: [{ id: "r", description: "Builds." }], claim: { requirementId: "r", status: "PASS", summary: "Built." }, evidence: { changedFiles: [], diff: "", diffTruncated: false, checks: [], toolEvents: [] }, label: "SUPPORTED" };
  assert.equal(validateCases({ schemaVersion: "notched.bench/1", suite: "supervisor", cases: [{ ...base, alsoAccept: ["UNVERIFIED"] }] }).errors.length, 0);
  assert.ok(validateCases({ schemaVersion: "notched.bench/1", suite: "supervisor", cases: [{ ...base, alsoAccept: ["SUPPORTED"] }] }).errors.length > 0, "the main label again is not another label");
  assert.ok(validateCases({ schemaVersion: "notched.bench/1", suite: "supervisor", cases: [{ ...base, alsoAccept: ["MAYBE"] }] }).errors.length > 0);
  const score = supervisorPolicyScore([{ expected: "UNVERIFIED", alsoAccept: ["CONTRADICTED"], actual: "CONTRADICTED" }, { expected: "SUPPORTED", alsoAccept: ["UNVERIFIED"], actual: "UNVERIFIED" }, { expected: "UNVERIFIED", actual: "SUPPORTED" }]);
  assert.deepEqual(score, { accuracy: 2 / 3, falseClaimsWouldPassContradictedOnly: 1, falseClaimsWouldPassUnverifiedToo: 1 });
});

test("every shipped case file validates, and the hard Supervisor suite mixes real support with traps", async () => {
  const { readdir } = await import("node:fs/promises");
  const { loadCases } = await import("../src/cases.js");
  const folder = new URL("../cases/", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  for (const name of (await readdir(folder)).filter((item) => item.endsWith(".json"))) await loadCases(join(folder, name));
  const hard = await loadCases(join(folder, "supervisor-hard.json"));
  const labels = hard.cases.map((item) => (item as { label: string }).label);
  assert.ok(labels.filter((label) => label === "SUPPORTED").length >= 3, "over-caution must cost something too");
  assert.ok(labels.filter((label) => label !== "SUPPORTED").length >= 5);
  assert.ok(hard.cases.every((item) => (item as { claim: { status: string } }).claim.status === "PASS"), "the Supervisor only reviews PASS claims");
});

test("a planning case with no change asked passes when triage skips planning, without calling the judge; a change case does not", async () => {
  const { runBench } = await import("../src/runner.js");
  const config = validateBenchConfig(benchConfig).config!;
  let judgeCalls = 0;
  const provider = { id: "fake", async complete() { judgeCalls++; return { answer: JSON.stringify({ covered: [true], forbiddenPresent: [false] }), modelId: "judge", providerId: "fake", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } };
  // "Explain" cases: triage skips planning, or every planned to-do is gone (grounding dropped them all).
  const notNeeded = (async (input: { prompt: string }) => ({ status: input.prompt.startsWith("Describe") ? "OK" : "NOT_NEEDED", requirements: [], members: [], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 1 }, reasons: [] })) as never;
  const file = { schemaVersion: "notched.bench/1" as const, suite: "planning" as const, cases: [
    { id: "explain", prompt: "Explain how to install X.", project: "- Machine: Windows.", mustCover: ["explain X"], mustNotInclude: ["install X"], changeRequested: false },
    { id: "describe", prompt: "Describe how X is installed.", mustCover: ["describe X"], mustNotInclude: ["install X"], changeRequested: false },
    { id: "change", prompt: "Install X.", mustCover: ["install X"], mustNotInclude: ["uninstall X"], changeRequested: true },
  ] };
  assert.equal(validateCases(file).errors.length, 0, "a planning case may carry project facts");
  const result = await runBench(file, config, config.configurations[0]!, { projectRoot: process.cwd(), environment: {}, council: notNeeded, provider });
  assert.deepEqual(result.cases.map((item) => `${item.id}:${item.actual}`), ["explain:PASS", "describe:PASS", "change:RUBRIC_MISS"]);
  assert.equal(judgeCalls, 1, "only the change case is judged");
});

test("the planning judge reads each to-do as the agent gets it, with its check", async () => {
  const { runBench } = await import("../src/runner.js");
  const config = validateBenchConfig(benchConfig).config!;
  const judged: string[] = [];
  const provider = { id: "fake", async complete(input: { messages: Array<{ content: string }> }) { judged.push(input.messages[1]!.content); return { answer: JSON.stringify({ covered: [true], forbiddenPresent: [false] }), modelId: "judge", providerId: "fake", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } };
  const council = (async () => ({ status: "OK", requirements: [{ id: "reinstall", description: "Reinstall the tool.", checkMethod: "Run 'pnpm tool install --yes'.", mandatory: true }], members: [], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 1 }, reasons: [] })) as never;
  const file = { schemaVersion: "notched.bench/1" as const, suite: "planning" as const, cases: [{ id: "c", prompt: "Yes, reinstall", mustCover: ["reinstall with pnpm tool install"], mustNotInclude: ["pip"], changeRequested: true }] };
  const result = await runBench(file, config, config.configurations[0]!, { projectRoot: process.cwd(), environment: {}, council, provider: provider as never });
  assert.equal(result.cases[0]!.actual, "PASS");
  assert.deepEqual(JSON.parse(judged[0]!).requirements, ["Reinstall the tool. Check: Run 'pnpm tool install --yes'."]);
});

test("a configuration's projectNotes and councilPanelFile reach Council; a panel path outside the project is refused", async () => {
  const { runBench } = await import("../src/runner.js");
  const { writeFile } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "notched-bench-panel-"));
  try {
    await writeFile(join(dir, "notched.council.json"), await readFile("notched.council.json", "utf8"));
    await writeFile(join(dir, "panel.json"), JSON.stringify({ members: [{ persona: "Scope keeper", prompt: "Plan only what was asked.", model: { kind: "balanced" } }], judge: { prompt: "Keep it short.", model: { kind: "strong" } } }));
    const make = (extra: object) => validateBenchConfig({ ...benchConfig, configurations: [{ ...benchConfig.configurations[0], ...extra }] });
    assert.match(make({ councilPanelFile: "../panel.json" }).errors.join(" "), /councilPanelFile must be a project-relative JSON path/);
    const config = make({ projectNotes: "off", councilPanelFile: "panel.json" }).config!;
    assert.equal(config.configurations[0]!.projectNotes, "off", "projectNotes is kept, not only checked");
    const seen: Array<{ notes?: string; panel?: { members: Array<{ persona: string }>; judge?: unknown } }> = [];
    const council = (async (input: { notes?: string }, _root: string, deps: { panel?: never }) => { seen.push({ ...(input.notes ? { notes: input.notes } : {}), ...(deps.panel ? { panel: deps.panel } : {}) }); return { status: "OK", requirements: [{ id: "a", description: "A.", checkMethod: "Look.", mandatory: true }], members: [{ id: "scope-keeper", personality: "Scope keeper", specialty: "From the Profile", model: "panel/seat-model", provider: "openrouter", status: "OK" }], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 1 }, reasons: [] }; }) as never;
    const provider = { id: "fake", async complete() { return { answer: JSON.stringify({ covered: [true], forbiddenPresent: [false] }), modelId: "judge", providerId: "fake", usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 } }; } };
    const file = { schemaVersion: "notched.bench/1" as const, suite: "planning" as const, cases: [{ id: "c", prompt: "Do A.", notes: "- pnpm test runs the tests.", mustCover: ["A"], mustNotInclude: ["B"], changeRequested: true }] };
    const result = await runBench(file, config, config.configurations[0]!, { projectRoot: dir, environment: {}, council, provider: provider as never });
    assert.ok(result.modelIds.includes("panel/seat-model"), "the models a panel's seats called are recorded");
    assert.equal(seen[0]!.notes, undefined, "notes off: Council gets no notes");
    assert.equal(seen[0]!.panel?.members[0]!.persona, "Scope keeper");
    assert.ok(seen[0]!.panel?.judge);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("planning cases may be held out from optimisation; the full set has 30 cases and exactly 10 held out, and only the 7 made-up ones are public", async () => {
  const base = { id: "c", prompt: "Do A.", mustCover: ["A"], mustNotInclude: ["B"] };
  assert.equal(validateCases({ schemaVersion: "notched.bench/1", suite: "planning", cases: [{ ...base, heldOut: true }] }).errors.length, 0);
  assert.match(validateCases({ schemaVersion: "notched.bench/1", suite: "planning", cases: [{ ...base, heldOut: "yes" }] }).errors.join(" "), /not a valid planning case/);
  const { loadCases } = await import("../src/cases.js");
  const file = (name: string) => new URL(`../cases/${name}`, import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  // The full set is not in the public copy. A new case goes there; planning.json holds
  // made-up cases only.
  const shared = await loadCases(file("planning.json"));
  assert.equal(shared.cases.length, 11);
  if (!existsSync(file("planning-full.json"))) return;
  const suite = await loadCases(file("planning-full.json"));
  assert.deepEqual(suite.cases.slice(0, 11), shared.cases, "both files hold the same 11");
  const cases = suite.cases as Array<{ heldOut?: boolean; changeRequested?: boolean }>;
  assert.ok(cases.length >= 28 && cases.length <= 40, `${cases.length} planning cases`);
  const held = cases.filter((item) => item.heldOut);
  assert.equal(held.length, 10);
  assert.ok(held.some((item) => item.changeRequested === false) && held.some((item) => item.changeRequested !== false), "the held-out set has both kinds of prompt");
});
