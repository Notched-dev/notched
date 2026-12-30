// Council in the background: a run whose to-dos are guidance does not wait for Council at the prompt; its plan reaches
// the agent with the first tool result after it is ready, and a stop never waits for it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK_EXIT, RunStore, backgroundPlanPath, readBackgroundPlan, runHook, writeBackgroundPlan, type HookOptions, type RunSetup } from "@notched/adapter-claude-code";
import type { CouncilResult, runCouncil } from "@notched/council";
import { BACKGROUND_PLANNING_LINE, createCouncilPlanner, type CouncilPlannerOptions } from "../src/plan.js";
import { startBackgroundPlan, type BackgroundPlanJob } from "../src/backgroundPlanner.js";

const PROMPT = "add email validation to the login form";
const CONFIG = {
  schemaVersion: "notched.council/1",
  tier: "cheap",
  budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 },
  members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
};
const OK: CouncilResult = {
  status: "OK",
  requirements: [{ id: "validate-email", description: "The login form rejects a malformed email.", checkMethod: "A unit test submits 'a@'.", mandatory: true }],
  members: [],
  calls: [],
  totals: { inputTokens: 600, outputTokens: 300, totalTokens: 900, costUsd: 0.0002, durationMs: 3400 },
  reasons: [],
};
const ADVISORY: RunSetup = { plan: true, supervise: false, gate: true, requirements: "advisory" };
const REQUIRED: RunSetup = { ...ADVISORY, requirements: "required" };

interface Harness { dir: string; stateDir: string; store: RunStore; jobs: BackgroundPlanJob[]; options: (setup?: RunSetup, planner?: CouncilPlannerOptions) => HookOptions }

async function withProject(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-bgplan-"));
  writeFileSync(join(dir, "notched.council.json"), JSON.stringify(CONFIG));
  const stateDir = join(dir, ".notched", "claude-code");
  const jobs: BackgroundPlanJob[] = [];
  const council: typeof runCouncil = async () => OK;
  const h: Harness = {
    dir,
    stateDir,
    store: new RunStore(stateDir),
    jobs,
    options: (setup = ADVISORY, planner: CouncilPlannerOptions = { grounding: false, council, background: async (job) => { jobs.push(job); } }) => ({
      projectRoot: dir,
      trackWorkingTree: false,
      setupRun: async () => setup,
      planRun: createCouncilPlanner(planner),
    }),
  };
  try {
    await fn(h);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const event = (dir: string, name: string, extra: Record<string, unknown> = {}) => JSON.stringify({ session_id: "bg", hook_event_name: name, cwd: dir, ...extra });
const toolResult = (dir: string) => event(dir, "PostToolUse", { tool_name: "Read", tool_input: { file_path: join(dir, "a.txt") }, tool_response: {} });
const sync = createCouncilPlanner({ grounding: false, council: async () => OK });
/** What the background process would write for the job: the ordinary planner's answer. */
async function finish(h: Harness, job: BackgroundPlanJob): Promise<void> {
  const plan = await sync(job.run, job.prompt, job.context);
  await writeBackgroundPlan(h.stateDir, job.run.runId, { requirements: plan.requirements, contextLines: plan.contextLines ?? [] });
}

test("an advisory run does not wait for Council: the prompt returns at once and the plan comes with the next tool result", () =>
  withProject(async (h) => {
    const started = await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), h.options());
    const runId = started.record!.runId!;
    assert.match(started.stdout ?? "", new RegExp(BACKGROUND_PLANNING_LINE.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(started.stdout ?? "", /validate-email/, "no to-dos yet");
    assert.equal(h.jobs.length, 1);
    assert.equal(h.jobs[0]!.prompt, PROMPT, "the job carries the prompt in memory");
    assert.equal(h.jobs[0]!.run.setup?.requirements, "advisory");
    assert.ok(!readFileSync(join(h.stateDir, "runs", `${runId}.json`), "utf8").includes(PROMPT), "the prompt is never stored");

    // A tool result before the plan is ready: nothing to show.
    const early = await runHook(toolResult(h.dir), h.options());
    assert.equal(early.exitCode, HOOK_EXIT.proceed);

    await finish(h, h.jobs[0]!);
    const shown = await runHook(toolResult(h.dir), h.options());
    assert.equal(shown.exitCode, HOOK_EXIT.block, "Claude Code shows a PostToolUse hook's stderr to Claude on exit 2");
    assert.match(shown.stderr ?? "", /Council finished planning this run in the background, [\d.]+ s after the prompt/);
    assert.match(shown.stderr ?? "", /- validate-email: The login form rejects a malformed email\. Check: A unit test submits 'a@'\./);
    assert.match(shown.stderr ?? "", /reports[\\/].*\.json/, "the agent is told where to report");
    assert.equal(shown.record?.planShown, true);
    const run = (await h.store.loadRun(runId))!;
    assert.deepEqual(run.requirements?.map((item) => item.id), ["validate-email"]);
    assert.ok(run.backgroundPlan?.shownAt);

    const again = await runHook(toolResult(h.dir), h.options());
    assert.equal(again.exitCode, HOOK_EXIT.proceed, "shown once");
  }));

test("a plan with no to-dos (a question) is taken in silently; a planning problem is shown once", () =>
  withProject(async (h) => {
    const first = (await runHook(event(h.dir, "UserPromptSubmit", { prompt: "what does this do?" }), h.options())).record!.runId!;
    await writeBackgroundPlan(h.stateDir, first, { requirements: [], contextLines: ["Council triage: no project change requested."] });
    assert.equal((await runHook(toolResult(h.dir), h.options())).exitCode, HOOK_EXIT.proceed);
    assert.ok((await h.store.loadRun(first))!.backgroundPlan?.arrivedAt);

    const second = (await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), h.options())).record!.runId!;
    await writeBackgroundPlan(h.stateDir, second, { problem: "Council did not run: Missing provider key for: openrouter" });
    const shown = await runHook(toolResult(h.dir), h.options());
    assert.equal(shown.exitCode, HOOK_EXIT.block);
    assert.match(shown.stderr ?? "", /Council did not run: Missing provider key for: openrouter\. This run has no Task Requirements/);
    assert.match((await h.store.loadRun(second))!.planProblem ?? "", /Missing provider key/);
  }));

test("a stop never waits for the plan: unfinished or late, the run records that the agent did not see it", () =>
  withProject(async (h) => {
    const first = (await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), h.options())).record!.runId!;
    await runHook(event(h.dir, "Stop", { stop_hook_active: false }), h.options());
    const unfinished = (await h.store.loadRun(first))!;
    assert.equal(unfinished.backgroundPlan?.notShown, "not-finished-at-stop");
    assert.equal(unfinished.requirements, undefined);

    const second = (await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), h.options())).record!.runId!;
    await finish(h, h.jobs[1]!);
    await runHook(event(h.dir, "Stop", { stop_hook_active: false }), h.options());
    const late = (await h.store.loadRun(second))!;
    assert.equal(late.backgroundPlan?.notShown, "arrived-after-stop");
    assert.equal(late.backgroundPlan?.unusedRequirements, 1);
    assert.equal(late.requirements, undefined, "to-dos the agent never saw are not the run's: nobody could report on them");
  }));

test("runs whose to-dos the gate requires, and messages that join a run, are planned before the agent goes on", () =>
  withProject(async (h) => {
    const required = await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), h.options(REQUIRED));
    assert.match(required.stdout ?? "", /- validate-email:/);
    assert.equal(h.jobs.length, 0);
    const planner = createCouncilPlanner({ grounding: false, council: async () => OK, background: async (job) => { h.jobs.push(job); } });
    const run = (await h.store.loadRun(required.record!.runId!))!;
    const joined = await planner({ ...run, setup: ADVISORY }, "also this", { projectRoot: h.dir, stateDir: h.stateDir, message: 1 });
    assert.equal(joined.background, undefined);
    assert.equal(h.jobs.length, 0);
  }));

test("when the background process cannot start, Council plans before the agent starts and says why", () =>
  withProject(async (h) => {
    const started = await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), h.options(ADVISORY, { grounding: false, council: async () => OK, background: async () => { throw new Error("spawn failed"); } }));
    assert.match(started.stdout ?? "", /- validate-email:/);
    assert.match(started.stdout ?? "", /Council could not plan in the background \(spawn failed\), so it planned before you started\./);
    assert.equal((await h.store.loadRun(started.record!.runId!))!.backgroundPlan, undefined);
  }));

test("a joined message's to-dos keep their ids; the background plan's clashing ids get a suffix", () =>
  withProject(async (h) => {
    const runId = (await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), h.options())).record!.runId!;
    await h.store.addMessage("bg", { sha256: "1".repeat(64), length: 4 }, new Date());
    await h.store.addMessagePlan(runId, { requirements: [{ id: "validate-email", description: "From the message." }] });
    await finish(h, h.jobs[0]!);
    await runHook(toolResult(h.dir), h.options());
    assert.deepEqual((await h.store.loadRun(runId))!.requirements?.map((item) => item.id), ["validate-email-2", "validate-email"]);
  }));

test("the real handoff: a detached process takes the job over a pipe, answers, and writes the plan file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-bgchild-"));
  try {
    const stateDir = join(dir, "state");
    const runId = "run-child-1";
    const job: BackgroundPlanJob = { run: { schema: "notched.claude-code.run/1", runId, flowId: "f", sessionId: "s", status: "active", startedAt: new Date().toISOString(), prompt: { sha256: "0".repeat(64), length: PROMPT.length } } as BackgroundPlanJob["run"], prompt: PROMPT, context: { projectRoot: dir, stateDir } };
    const child = fileURLToPath(new URL("./fixtures/backgroundPlanChild.ts", import.meta.url));
    const started = Date.now();
    await startBackgroundPlan(job, { args: [...process.execArgv, child] });
    const waited = Date.now() - started;
    let file;
    for (let i = 0; i < 100 && !(file = await readBackgroundPlan(stateDir, runId)); i++) await new Promise((done) => setTimeout(done, 50));
    assert.ok(file, `no plan file at ${backgroundPlanPath(stateDir, runId)}`);
    assert.ok("requirements" in file!.result);
    assert.equal(file!.result.requirements[0]!.description, `Planned for a prompt of ${PROMPT.length} characters.`, "the prompt crossed the pipe");
    assert.ok(waited < 5_000, `the hook waited ${waited} ms`);

    await assert.rejects(startBackgroundPlan(job, { args: ["-e", "process.exit(3)"] }), /exited \(3\) before taking the job/);
    await assert.rejects(startBackgroundPlan(job, { args: ["-e", "process.stdout.write('nope\\n')"] }), /nope/);
    assert.ok(!existsSync(join(dir, "prompt.txt")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receipts say when a background plan reached the agent, or that it never did, under one limitation code", async () => {
  const { backgroundPlanLimitation } = await import("@notched/adapter-claude-code");
  const { limitationCode } = await import("@notched/receipts");
  const base = { schema: "notched.claude-code.run/1", runId: "r", flowId: "f", sessionId: "s", status: "ended", startedAt: "2026-12-05T10:00:00.000Z", prompt: { sha256: "0".repeat(64), length: 1 } } as const;
  const shown = backgroundPlanLimitation({ ...base, requirements: [{ id: "a", description: "A." }], backgroundPlan: { startedAt: "2026-12-05T10:00:00.000Z", arrivedAt: "2026-12-05T10:00:06.500Z", shownAt: "2026-12-05T10:00:06.500Z" } });
  assert.equal(shown, "Council planned this run in the background; its to-dos reached the agent 6.5 s after the prompt, so the agent's first actions were not planned.");
  const late = backgroundPlanLimitation({ ...base, backgroundPlan: { startedAt: "x", arrivedAt: "y", notShown: "arrived-after-stop", unusedRequirements: 2 } });
  assert.match(late ?? "", /its 2 to-do\(s\) arrived after the agent stopped, so the agent never saw them/);
  const unfinished = backgroundPlanLimitation({ ...base, backgroundPlan: { startedAt: "x", notShown: "not-finished-at-stop" } });
  assert.match(unfinished ?? "", /had not finished when the agent stopped/);
  for (const line of [shown, late, unfinished]) assert.equal(limitationCode(line!), "planned-in-background");
  assert.equal(backgroundPlanLimitation({ ...base }), undefined, "planned before the agent started: nothing to say");
  assert.equal(backgroundPlanLimitation({ ...base, backgroundPlan: { startedAt: "x", arrivedAt: "y", shownAt: "y" } }), undefined, "a question: no to-dos, nothing to say");
});

test("a tool result in the window where the plan usually lands waits briefly for it instead of leaving it for the next action", () =>
  withProject(async (h) => {
    const T0 = Date.parse("2026-12-05T20:26:54.891Z");
    const at = (ms: number) => ({ ...h.options(), now: () => new Date(T0 + ms), backgroundPlanWait: { fromMs: 3_000, untilMs: 7_000, maxMs: 5_000 } });
    await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), at(0));

    // Too early in planning to be worth waiting for: no wait.
    const early = await runHook(toolResult(h.dir), at(1_000));
    assert.equal(early.exitCode, HOOK_EXIT.proceed);
    assert.equal(early.record?.planWaitMs, undefined);

    // 3.3 s in, the plan lands 200 ms later (as in the fresh-project run where it missed by 0.7 s): this result carries it.
    // A generous limit (5 s) so a busy machine cannot make the plan miss it; the point is that the wait ends when the
    // plan lands, not at the limit.
    let finished: Promise<void> = Promise.resolve();
    setTimeout(() => { finished = finish(h, h.jobs[0]!); }, 200);
    const started = Date.now();
    const shown = await runHook(toolResult(h.dir), at(3_300));
    await finished;
    assert.equal(shown.exitCode, HOOK_EXIT.block);
    assert.match(shown.stderr ?? "", /- validate-email:/);
    assert.equal(shown.record?.planShown, true);
    // The hook's own measure, not wall clock (the whole hook call runs longer when the full suite is busy): it stopped
    // waiting when the plan landed, well before the 5,000 ms limit.
    const waited = shown.record?.planWaitMs ?? 0;
    assert.ok(waited >= 150 && waited < 4_000, `waited ${waited} ms (${Date.now() - started} ms in all), only until the plan was there`);
  }));

test("the wait is bounded: a plan still not ready lets the tool result through, and past the window nothing waits", () =>
  withProject(async (h) => {
    const T0 = Date.parse("2026-12-05T20:26:54.891Z");
    const at = (ms: number) => ({ ...h.options(), now: () => new Date(T0 + ms), backgroundPlanWait: { fromMs: 3_000, untilMs: 7_000, maxMs: 300 } });
    await runHook(event(h.dir, "UserPromptSubmit", { prompt: PROMPT }), at(0));
    const waited = await runHook(toolResult(h.dir), at(4_000));
    assert.equal(waited.exitCode, HOOK_EXIT.proceed);
    // The hook's own measure (wall clock runs slower when the full suite is busy): it gave up near the 300 ms limit.
    const ms = waited.record?.planWaitMs ?? 0;
    assert.ok(ms >= 280 && ms < 1_000, `waited ${ms} ms`);
    const late = await runHook(toolResult(h.dir), at(9_000));
    assert.equal(late.record?.planWaitMs, undefined, "slow planning does not add a wait to every tool result");
    const never = await runHook(toolResult(h.dir), { ...at(4_000), backgroundPlanWait: false });
    assert.equal(never.record?.planWaitMs, undefined);
  }));
