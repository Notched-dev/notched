import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK_EXIT, RunStore, runHook, writeCouncilRecord, type HookOptions } from "@notched/adapter-claude-code";
import { projectProfileFileText, PROJECT_PROFILE_FILE, validateProfilePackageV2 } from "@notched/profiles";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import type { EvaluatorJudge } from "../src/evaluator.js";
import { createProfileGuidance } from "../src/flowRun.js";
import { createCoreStopGate } from "../src/gate.js";
import { createProfileSetup } from "../src/setup.js";
import { createLiveSupervisor } from "../src/supervise.js";
import { createCouncilPlanner } from "../src/plan.js";
import type { CouncilPanel, runCouncil } from "@notched/council";
import { initRepo } from "../../../scripts/test-repo.js";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../packages/profiles/test/fixtures");

/** A small open v2 Profile exercising guidance, rule settings, checks, a guard, and a conditional evaluator. */
const TEST_FLOW = {
  schemaVersion: "notched.profile/2",
  id: "test-flow",
  version: "1.0",
  displayName: "Test Flow",
  metadata: { publisherId: "candidate", summary: "Candidate: a test flow." },
  prompts: {
    guide: { text: "Write the failing test first.\nThen fix the code." },
    judge: { text: "Did the change fix the reported bug without changing unrelated behaviour?" },
  },
  blocks: {
    guide: { type: "agent-guidance", prompt: "guide" },
    rules: { type: "supervisor-rules", rules: { "skip-verification": "ask", "test-disabled": "block", "repeat-without-change": { action: "nudge", limit: 2 } } },
    checks: { type: "checks" },
    deps: { type: "guard", checks: ["dependencies-unchanged", "tests-not-removed"], settings: { blocks: "fail" } },
    judge: { type: "evaluator", prompt: "judge", model: "strong", settings: { blocks: "fail" } },
    gate: { type: "gate" },
  },
  editions: [
    { id: "standard", label: "Standard", onPrompt: ["guide"], onTool: ["rules"], onStop: ["checks", "deps", { block: "judge", when: "checks.passed" }, "gate"] },
  ],
  defaultEditionId: "standard",
};

interface V2Harness {
  /** The scratch library the harness lists v2 packages from. */
  library: { libraryDir: string };
  dir: string;
  options: HookOptions;
  store: RunStore;
  judged: number;
  verdict: "PASS" | "FAIL" | "UNKNOWN";
}

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, windowsHide: true, stdio: "ignore" });
const event = (dir: string, body: object) => JSON.stringify({ session_id: "v2", cwd: dir, ...body });
const prompt = (dir: string) => event(dir, { hook_event_name: "UserPromptSubmit", prompt: "fix the bug" });
const stop = (dir: string) => event(dir, { hook_event_name: "Stop", stop_hook_active: false });
const write = (dir: string, phase: "PreToolUse" | "PostToolUse", file: string, content: string) => event(dir, { hook_event_name: phase, tool_name: "Write", tool_input: { file_path: join(dir, file), content } });
const bash = (dir: string, phase: "PreToolUse" | "PostToolUse", command: string) => event(dir, { hook_event_name: phase, tool_name: "Bash", tool_input: { command } });

async function withV2(pkg: { file: string; json?: object; copyFrom?: string }, selection: { profileId: string; editionId: string }, checkExit: number, fn: (h: V2Harness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-v2-run-"));
  const libraryDir = mkdtempSync(join(tmpdir(), "notched-v2-lib-"));
  try {
    if (pkg.json) writeFileSync(join(libraryDir, pkg.file), JSON.stringify(pkg.json, null, 2));
    if (pkg.copyFrom) copyFileSync(pkg.copyFrom, join(libraryDir, pkg.file));
    initRepo(dir);
    writeFileSync(join(dir, "notched.config.json"), JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "-e", `process.exit(${checkExit})`], workingDirectory: ".", timeoutMs: 30000 }] }));
    writeFileSync(join(dir, "notched.council.json"), "{}");
    writeFileSync(join(dir, "notched.supervisor.json"), JSON.stringify({ schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "test/model", budgets: { maxTotalTokens: 1000, maxCostUsd: 0.01, maxTimeMs: 1000, maxOutputTokens: 100 }, maxDiffChars: 1000 }));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "p", dependencies: { left: "1.0.0" } }));
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "a.test.js"), "test('a', () => {});\n");
    writeFileSync(join(dir, PROJECT_PROFILE_FILE), projectProfileFileText({ profileId: selection.profileId, version: "1.0", intensityId: selection.editionId }));
    const library = { libraryDir };
    const harness: V2Harness = { library, dir, store: new RunStore(join(dir, ".notched", "claude-code")), options: {}, judged: 0, verdict: "PASS" };
    const judge: EvaluatorJudge = async () => {
      harness.judged += 1;
      return { verdict: harness.verdict, reason: `judged ${harness.verdict}.`, model: "test/model", usage: { inputTokens: 300, outputTokens: 20, costUsd: 0.00012 } };
    };
    harness.options = {
      projectRoot: dir,
      setupRun: createProfileSetup({ library }),
      runContext: createProfileGuidance({ library }),
      planRun: async () => ({ requirements: [] }),
      supervise: createLiveSupervisor(),
      stopGate: createCoreStopGate({ library, judge }),
    };
    await fn(harness);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(libraryDir, { recursive: true, force: true });
  }
}

const TEST_PKG = { file: "test-flow-1.0.json", json: TEST_FLOW };
const TEST_SELECTION = { profileId: "test-flow", editionId: "standard" };

test("the test flow is a valid v2 package", () => {
  assert.deepEqual(validateProfilePackageV2(TEST_FLOW).errors, []);
});

test("a v2 edition adds the Profile's guidance to the prompt and says what it runs", () =>
  withV2(TEST_PKG, TEST_SELECTION, 0, async (h) => {
    const result = await runHook(prompt(h.dir), h.options);
    assert.match(result.stdout!, /This run follows Test Flow · General · Notch 2/);
    assert.match(result.stdout!, /the Stop gate runs this Profile's stop steps/);
    assert.match(result.stdout!, /Guidance from Test Flow · General · Notch 2/);
    assert.match(result.stdout!, /Write the failing test first\./);
    const run = await h.store.loadRun(result.record!.runId!);
    assert.equal(run?.setup?.flow, "notched.profile/2");
    assert.equal(JSON.stringify(run).includes("Write the failing test first"), false, "the run record keeps no prompt text");
  }));

test("Supervisor rules follow the edition: ask asks, a nudge-by-default rule set to block blocks, a limit is used", () =>
  withV2(TEST_PKG, TEST_SELECTION, 0, async (h) => {
    await runHook(prompt(h.dir), h.options);
    const asked = await runHook(bash(h.dir, "PreToolUse", "git commit -m x --no-verify"), h.options);
    assert.equal(asked.exitCode, HOOK_EXIT.block);
    assert.match(asked.stderr!, /Ask the user before you continue: This command skips verification hooks/);
    const skipped = await runHook(write(h.dir, "PreToolUse", "test/a.test.js", "it.skip('a', () => {});"), h.options);
    assert.equal(skipped.exitCode, HOOK_EXIT.block, "test-disabled is a block in this edition, before the edit happens");
    assert.match(skipped.stderr!, /\(test-disabled\)/);
    await runHook(bash(h.dir, "PostToolUse", "npm test"), h.options);
    const second = await runHook(bash(h.dir, "PostToolUse", "npm test"), h.options);
    assert.match(second.stderr ?? "", /run `npm test` 2 times without changing any file/, "the edition's limit of 2 applies");
  }));

test("guards catch an added dependency and a removed test file, and block because the edition says fail", () =>
  withV2(TEST_PKG, TEST_SELECTION, 0, async (h) => {
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    writeFileSync(join(h.dir, "package.json"), JSON.stringify({ name: "p", dependencies: { left: "1.0.0", right: "2.0.0" } }));
    unlinkSync(join(h.dir, "test", "a.test.js"));
    await runHook(write(h.dir, "PostToolUse", "package.json", "{}"), h.options);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate FAIL/);
    assert.match(result.stderr!, /Guard dependencies-unchanged: Dependencies changed: package\.json: added right@2\.0\.0/);
    assert.match(result.stderr!, /Guard tests-not-removed: Test files were removed: test\/a\.test\.js/);
    const run = await h.store.loadRun(runId);
    const envelope = JSON.parse(readFileSync(join(h.dir, run!.gate!.receiptPath!), "utf8"));
    assert.equal(envelope.receipt.profile.id, "test-flow");
    assert.equal(envelope.receipt.profile.intensityId, "standard");
    assertStoredReceipt(envelope);
  }));

test("an evaluator runs only when its condition holds, and its blocks setting decides", () =>
  withV2(TEST_PKG, TEST_SELECTION, 0, async (h) => {
    await runHook(prompt(h.dir), h.options);
    writeFileSync(join(h.dir, "fix.js"), "export const x = 1;\n");
    await runHook(write(h.dir, "PostToolUse", "fix.js", "x"), h.options);
    h.verdict = "FAIL";
    const failed = await runHook(stop(h.dir), h.options);
    assert.equal(h.judged, 1);
    assert.equal(failed.exitCode, HOOK_EXIT.block);
    assert.match(failed.stderr!, /Model judgment \(test\/model\) for 'judge': failed/);
    h.verdict = "UNKNOWN";
    const unsure = await runHook(stop(h.dir), h.options);
    assert.equal(h.judged, 2);
    assert.equal(unsure.exitCode, HOOK_EXIT.proceed, "blocks: fail lets an unsure judgment through");
    const run = await h.store.loadRun(unsure.record!.runId!);
    const limitations: string[] = limitationTexts(JSON.parse(readFileSync(join(h.dir, run!.gate!.receiptPath!), "utf8")));
    assert.ok(limitations.some((item) => /not sure/.test(item)), "the unsure judgment is recorded as a limitation");
  }));

test("a receipt lists the run's model calls: Council in attempt 1 only, each Supervisor look once, each evaluator per attempt", () =>
  withV2(TEST_PKG, TEST_SELECTION, 0, async (h) => {
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    const stateDir = join(h.dir, ".notched", "claude-code");
    await writeCouncilRecord(stateDir, {
      runId, status: "OK", requirements: [], members: [], reasons: [],
      calls: [{ memberId: "judge", attempt: 1, providerId: "openrouter", configuredModelId: "vendor/m", answeredModelId: "vendor/m-1", inputTokens: 1000, outputTokens: 100, costUsd: 0.0004, durationMs: 1500 }],
      totals: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100, costUsd: 0.0004, durationMs: 1500 },
      triage: { status: "CHANGE_REQUESTED", providerId: "jev", configuredModelId: "jev-latest", answeredModelId: "jev-1.14.0", inputTokens: 1200, outputTokens: 20, costStatus: "NOT_REPORTED", durationMs: 250 },
    });
    const look = (ok: boolean) => JSON.stringify({ schema: "notched.claude-code.supervisor-model/1", runId, at: new Date().toISOString(), rule: "r", block: "b", durationMs: 40, ...(ok ? { ok: true, model: "vendor/look", provider: "openrouter", answer: "a", usage: { inputTokens: 50, outputTokens: 5 } } : { ok: false, reason: "no key" }) });
    mkdirSync(join(stateDir, "supervisor-model"), { recursive: true });
    writeFileSync(join(stateDir, "supervisor-model", `${runId}.jsonl`), `${look(true)}\n`);
    writeFileSync(join(h.dir, "fix.js"), "export const x = 1;\n");
    await runHook(write(h.dir, "PostToolUse", "fix.js", "x"), h.options);
    h.verdict = "FAIL";
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.block);
    await new Promise((done) => setTimeout(done, 5));
    appendFileSync(join(stateDir, "supervisor-model", `${runId}.jsonl`), `${look(false)}\n`);
    h.verdict = "PASS";
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.proceed);

    const read = (attempt: number) => JSON.parse(readFileSync(join(stateDir, "receipts", `${runId}.attempt-${attempt}.receipt.json`), "utf8"));
    const one = read(1);
    const two = read(2);
    assertStoredReceipt(one);
    assertStoredReceipt(two);
    const summary = (envelope: any) => envelope.receipt.steps.filter((step: any) => step.kind !== "step").map((step: any) => `${step.id}:${step.kind}:${step.status}:${step.calls?.length ?? 0}`);
    assert.deepEqual(summary(one), ["council-triage:triage:PASS:1", "council:council:PASS:1", "supervisor-look-1:supervisor-look:PASS:1", "profile-judge:evaluator:FAIL:1"]);
    assert.deepEqual(summary(two), ["supervisor-look-1:supervisor-look:UNKNOWN:0", "profile-judge:evaluator:PASS:1"], "Council and the first look are not counted again");
    const call = (envelope: any, id: string) => envelope.receipt.steps.find((step: any) => step.id === id).calls[0];
    assert.deepEqual(call(one, "council-triage"), { provider: "jev", model: "jev-1.14.0", inputTokens: 1200, outputTokens: 20, durationMs: 250, billing: { kind: "own-key" } }, "Jev reports no cost, so none is invented");
    assert.deepEqual(call(one, "council").billing, { kind: "own-key", costUsd: 0.0004 });
    assert.deepEqual(call(one, "profile-judge"), { provider: "openrouter", model: "test/model", inputTokens: 300, outputTokens: 20, billing: { kind: "own-key", costUsd: 0.00012 } });
    const triage = one.receipt.steps.find((step: any) => step.id === "council-triage");
    const council = one.receipt.steps.find((step: any) => step.id === "council");
    assert.equal(triage.completedAt, council.startedAt, "Council's parts follow one another from the run's start");
    assert.equal(one.receipt.mode, "local");
  }));

test("when the checks fail, the evaluator that waits for passing checks does not run", () =>
  withV2(TEST_PKG, TEST_SELECTION, 1, async (h) => {
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    writeFileSync(join(h.dir, "fix.js"), "export const x = 1;\n");
    await runHook(write(h.dir, "PostToolUse", "fix.js", "x"), h.options);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.equal(h.judged, 0);
    const run = await h.store.loadRun(runId);
    const envelope = JSON.parse(readFileSync(join(h.dir, run!.gate!.receiptPath!), "utf8"));
    assert.ok(limitationTexts(envelope).some((item: string) => /Stop step 'judge' did not run: it runs only when the checks passed/.test(item)));
  }));

test("an edition with a sealed prompt or pinned model is refused with the reason, and the run falls back", () =>
  withV2({ file: "bug-hunter-1.0.json", copyFrom: join(FIXTURES, "bug-hunter-1.0.json") }, { profileId: "bug-hunter", editionId: "strict" }, 0, async (h) => {
    const result = await runHook(prompt(h.dir), h.options);
    assert.match(result.stdout!, /The project's Notched setup could not be used: .*(sealed prompt|pins the model)/);
    assert.match(result.stdout!, /This run uses the fallback instead/);
    const run = await h.store.loadRun(result.record!.runId!);
    assert.equal(run?.setup?.flow, undefined);
    assert.ok(run?.setupProblem);
  }));

test("Safe Refactor sets up: planning with its own Council, guidance, and notes", () =>
  withV2({ file: "safe-refactor-1.0.json", copyFrom: join(FIXTURES, "safe-refactor-1.0.json") }, { profileId: "safe-refactor", editionId: "standard" }, 0, async (h) => {
    const result = await runHook(prompt(h.dir), h.options);
    assert.doesNotMatch(result.stdout!, /could not be used/);
    assert.match(result.stdout!, /This run follows Safe Refactor/);
    assert.match(result.stdout!, /Council plans with this Profile's own members and instructions/);
    const run = await h.store.loadRun(result.record!.runId!);
    assert.equal(run?.setup?.plan, true);
    assert.ok(run?.setup?.councilFromProfile?.members.length, "the seam for the Profile's Council is recorded");
  }));

test("the planner plans with the edition's own Council: its members' instructions, judge, and maxTodos", () =>
  withV2({ file: "safe-refactor-1.0.json", copyFrom: join(FIXTURES, "safe-refactor-1.0.json") }, { profileId: "safe-refactor", editionId: "standard" }, 0, async (h) => {
    writeFileSync(join(h.dir, "notched.council.json"), JSON.stringify({
      schemaVersion: "notched.council/1", tier: "cheap",
      budgets: { maxTotalTokens: 8000, maxCostUsd: 0.04, maxTimeMs: 10_000, maxOutputTokensPerCall: 1000 },
      members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/m" })),
    }));
    let received: CouncilPanel | undefined;
    const council: typeof runCouncil = async (_input, _root, dependencies = {}) => {
      received = dependencies.panel;
      return { status: "OK", requirements: [{ id: "req-a", description: "Keep behaviour.", checkMethod: "Run the tests." }], members: [], calls: [], totals: { inputTokens: 1, outputTokens: 1, totalTokens: 2, durationMs: 1 }, reasons: [] } as unknown as Awaited<ReturnType<typeof runCouncil>>;
    };
    const fixture = JSON.parse(readFileSync(join(FIXTURES, "safe-refactor-1.0.json"), "utf8"));
    const result = await runHook(prompt(h.dir), { ...h.options, planRun: createCouncilPlanner({ council, grounding: false, conversation: false, library: h.library }) });
    assert.match(result.stdout!, /req-a/);
    assert.ok(received, "the Profile's panel reached Council");
    const plan = Object.values(fixture.blocks).find((block: any) => block.type === "council") as any;
    assert.deepEqual(received!.members.map((member) => member.persona), plan.members.map((member: any) => member.persona));
    assert.equal(received!.members[0]!.prompt, fixture.prompts[plan.members[0].prompt].text, "the member's instructions come from the package");
    if (plan.settings?.maxTodos !== undefined) assert.equal(received!.maxTodos, plan.settings.maxTodos);
    const record = readFileSync(join(h.dir, ".notched", "claude-code", "council", `${result.record!.runId}.json`), "utf8");
    assert.equal(record.includes(fixture.prompts[plan.members[0].prompt].text), false, "the Council record never holds prompt text");
  }));

test("an edition that requires a check gets a valid receipt that cites the check's log (seen live: refused every time)", () =>
  withV2({ file: "required-checks-1.0.json", json: {
    ...TEST_FLOW, id: "required-checks", displayName: "Required Checks",
    blocks: { ...TEST_FLOW.blocks, checks: { type: "checks", settings: { required: ["unit"] } } },
  } }, { profileId: "required-checks", editionId: "standard" }, 0, async (h) => {
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    writeFileSync(join(h.dir, "fix.js"), "export const fixed = true;\n");
    await runHook(write(h.dir, "PostToolUse", "fix.js", "x"), h.options);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.proceed, result.stderr);
    const run = await h.store.loadRun(runId);
    const envelope = JSON.parse(readFileSync(join(h.dir, run!.gate!.receiptPath!), "utf8"));
    assertStoredReceipt(envelope);
    const required = envelope.receipt.evaluators.find((item: any) => item.id === "profile-checks");
    assert.equal(required.result.status, "PASS");
    assert.ok(required.result.evidenceRefs.every((ref: string) => envelope.receipt.evidence.some((item: any) => item.ref === ref)), "every cited log is in the receipt's evidence");
    assert.equal(new Set(envelope.receipt.evidence.map((item: any) => item.ref)).size, envelope.receipt.evidence.length, "no evidence entry twice");
  }));
