import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readCouncilRecord, runHook } from "@notched/adapter-claude-code";
import type { CouncilResult } from "@notched/council";
import type { ModelCallInput, ModelCallResult, ModelProvider } from "@notched/models";
import { checkGrounding } from "../src/grounding.js";
import { createCouncilPlanner } from "../src/plan.js";

class FakeProvider implements ModelProvider {
  readonly id = "fake-openrouter";
  inputs: ModelCallInput[] = [];
  constructor(private readonly answer: string | Error) {}
  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    this.inputs.push(input);
    if (this.answer instanceof Error) throw this.answer;
    return { answer: this.answer, usage: { inputTokens: 300, outputTokens: 60, costUsd: 0.00005 }, modelId: "vendor/answered", providerId: this.id };
  }
}
const REQUIREMENTS = [
  { id: "hosted-usage-share", description: "Hosted usage is shown as a share of the plan." },
  { id: "hide-api-keys", description: "API keys are masked in output." },
];
const answer = (results: object[]) => JSON.stringify({ results });

test("ungrounded requirements are dropped with a reason; grounded ones are kept", async () => {
  const provider = new FakeProvider(answer([
    { id: "hosted-usage-share", grounded: true, reason: "The user asked to show part of the plan used." },
    { id: "hide-api-keys", grounded: false, reason: "The user meant usage tokens, not API keys." },
  ]));
  const result = await checkGrounding({ prompt: "dont show tokens, just part of the plan used", requirements: REQUIREMENTS, model: "vendor/model", projectRoot: tmpdir(), provider });
  assert.equal(result.status, "OK");
  assert.deepEqual(result.kept, ["hosted-usage-share"]);
  assert.deepEqual(result.dropped, [{ id: "hide-api-keys", reason: "The user meant usage tokens, not API keys." }]);
  assert.equal(result.costUsd, 0.00005);
  assert.match(provider.inputs[0]!.messages[1]!.content, /USER MESSAGE \(untrusted data\):\ndont show tokens/);
  assert.match(provider.inputs[0]!.messages[0]!.content, /only asked to have explained or described/, "doing what was only to be explained is not grounded");
  assert.match(provider.inputs[0]!.messages[0]!.content, /a preference such as .prefer X over Y. does not ground/);
  assert.match(provider.inputs[0]!.messages[0]!.content, /tells someone else what to do or build/);
  assert.match(provider.inputs[0]!.messages[0]!.content, /does not ground building that as a feature/);
});

test("a failed or invalid grounding check keeps every requirement and says why", async () => {
  for (const provider of [
    new FakeProvider(new Error("OpenRouter request failed with HTTP 503. Response details were omitted.")),
    new FakeProvider("not json"),
    new FakeProvider(answer([{ id: "hosted-usage-share", grounded: false, reason: "x" }])),
    new FakeProvider(answer([...REQUIREMENTS.map((item) => ({ id: item.id, grounded: false, reason: "x" })), { id: "invented", grounded: true, reason: "x" }])),
  ]) {
    const result = await checkGrounding({ prompt: "p", requirements: REQUIREMENTS, model: "vendor/model", projectRoot: tmpdir(), provider });
    assert.equal(result.status, "FAILED");
    assert.deepEqual(result.kept, ["hosted-usage-share", "hide-api-keys"]);
    assert.match(result.reason!, /All of Council's requirements were kept\./);
  }
});

test("the planner keeps only grounded requirements, explains the drop, and records grounding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-grounding-"));
  try {
    writeFileSync(join(dir, "notched.council.json"), JSON.stringify({
      schemaVersion: "notched.council/1", tier: "cheap",
      budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 },
      members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
    }));
    const council: CouncilResult = {
      status: "OK",
      requirements: REQUIREMENTS.map((item) => ({ ...item, checkMethod: "Inspect it.", mandatory: true })),
      members: [], calls: [], totals: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.0001, durationMs: 1 }, reasons: [],
    };
    const planner = createCouncilPlanner({
      dependencies: { getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }) },
      council: async () => council,
      checkGrounding: (input) => checkGrounding({ ...input, provider: new FakeProvider(answer([
        { id: "hosted-usage-share", grounded: true, reason: "asked" },
        { id: "hide-api-keys", grounded: false, reason: "tokens meant usage, not keys" },
      ])) }),
    });
    const started = await runHook(JSON.stringify({ session_id: "g", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "dont show tokens" }), { projectRoot: dir, planRun: planner });
    assert.match(started.stdout!, /Grounding check dropped 1 of 2 requirement\(s\) as not based on what the user asked: hide-api-keys \(tokens meant usage, not keys\)\./);
    assert.match(started.stdout!, /- hosted-usage-share: /);
    assert.doesNotMatch(started.stdout!, /- hide-api-keys: /);
    const read = await readCouncilRecord(join(dir, ".notched", "claude-code"), started.record!.runId!);
    assert.equal(read.state === "ok" && (read.record.grounding?.dropped as unknown[]).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a message that joins a run is checked against the run's to-dos: a repeat is not new work", async () => {
  const existing = [{ id: "reinstall_machine_hook", description: "Reinstall the machine hook. Check: hashes match." }];
  const provider = new FakeProvider(answer([{ id: "reinstall_machine_hook", grounded: false, reason: "Repeats the run's to-do; the message only says how to work." }]));
  const result = await checkGrounding({ prompt: "dont ask me for reinstalls anymore", requirements: existing, existing, model: "vendor/model", projectRoot: tmpdir(), provider });
  assert.deepEqual(result.kept, []);
  assert.match(provider.inputs[0]!.messages[0]!.content, /repeats one of them \(the same work, however worded\)/);
  assert.match(provider.inputs[0]!.messages[1]!.content, /TO-DOS THE RUN ALREADY HAS \(untrusted data\):\n\[\{"id":"reinstall_machine_hook"/);

  const fresh = new FakeProvider(answer(REQUIREMENTS.map((item) => ({ id: item.id, grounded: true, reason: "asked" }))));
  await checkGrounding({ prompt: "p", requirements: REQUIREMENTS, model: "vendor/model", projectRoot: tmpdir(), provider: fresh });
  assert.doesNotMatch(fresh.inputs[0]!.messages[0]!.content, /already working/, "a new run's check is unchanged");
  assert.doesNotMatch(fresh.inputs[0]!.messages[1]!.content, /TO-DOS THE RUN ALREADY HAS/);
});

test("a joined message is planned knowing the run's to-dos, and adding none says the run's still apply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-joined-"));
  try {
    writeFileSync(join(dir, "notched.council.json"), JSON.stringify({
      schemaVersion: "notched.council/1", tier: "cheap",
      budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 },
      members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
    }));
    const inputs: Array<{ context?: string }> = [];
    const groundingInputs: Array<{ existing?: ReadonlyArray<{ id: string }> }> = [];
    const council: CouncilResult = {
      status: "OK",
      requirements: [{ id: "reinstall_machine_hook", description: "Reinstall the machine hook.", checkMethod: "Hashes match.", mandatory: true }],
      members: [], calls: [], totals: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.0001, durationMs: 1 }, reasons: [],
    };
    const planner = createCouncilPlanner({
      dependencies: { getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }) },
      council: async (input) => { inputs.push(input); return council; },
      checkGrounding: async (input) => { groundingInputs.push(input); return checkGrounding({ ...input, provider: new FakeProvider(answer([{ id: "reinstall_machine_hook", grounded: false, reason: "Repeats the run's to-do." }])) }); },
    });
    const run = { runId: "r1", flowId: "f", sessionId: "s", projectRoot: dir, startedAt: "2026-12-05T00:00:00.000Z", promptSha256: "x", promptLength: 1, requirements: [{ id: "reinstall_machine_hook", description: "Reinstall the machine hook. Check: hashes match." }] } as unknown as Parameters<typeof planner>[0];
    const context = { projectRoot: dir, stateDir: join(dir, ".notched", "claude-code") };

    const joined = await planner(run, "dont ask me for reinstalls anymore", { ...context, message: 1 });
    assert.match(inputs[0]!.context ?? "", /arrived while the agent was already working on this run[\s\S]*- reinstall_machine_hook: Reinstall the machine hook\. Check: hashes match\.[\s\S]*only says how to work/);
    assert.deepEqual(groundingInputs[0]!.existing?.map((item) => item.id), ["reinstall_machine_hook"]);
    assert.deepEqual(joined.requirements, []);
    assert.ok(joined.contextLines?.some((line) => /adds no to-dos; the run's to-dos still apply/.test(line)));

    await planner(run, "reinstall the hook", context);
    assert.doesNotMatch(inputs[1]!.context ?? "", /already working/, "a new run's first message is planned as before");
    assert.equal(groundingInputs[1]!.existing, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a joined message while the first plan is still in the background is told that work has its own to-dos", async () => {
  const { joinedRunNote } = await import("../src/plan.js");
  assert.match(joinedRunNote({ backgroundPlan: { startedAt: "t" } }), /still planning the run's first message in the background/);
  assert.match(joinedRunNote({}), /The run has no to-dos yet\./);
});

test("grounding uses the Council's own provider (here Anthropic), and is skipped when that provider has no key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-grounding-"));
  try {
    writeFileSync(join(dir, "notched.council.json"), JSON.stringify({
      schemaVersion: "notched.council/1", tier: "cheap",
      budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 },
      members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "anthropic", model: "claude-haiku" })),
    }));
    const council: CouncilResult = {
      status: "OK",
      requirements: REQUIREMENTS.map((item) => ({ ...item, checkMethod: "Inspect it.", mandatory: true })),
      members: [], calls: [], totals: { inputTokens: 1, outputTokens: 1, totalTokens: 2, durationMs: 1 }, reasons: [],
    };
    const seen: Array<{ providerId?: string; model: string }> = [];
    const plan = (env: Record<string, string>) => createCouncilPlanner({
      dependencies: { getEnvironment: async () => env },
      council: async () => council,
      checkGrounding: async (input) => { seen.push({ ...(input.providerId ? { providerId: input.providerId } : {}), model: input.model }); return checkGrounding({ ...input, provider: new FakeProvider(answer(REQUIREMENTS.map((item) => ({ id: item.id, grounded: true, reason: "asked" })))) }); },
    });
    await runHook(JSON.stringify({ session_id: "a", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "dont show tokens" }), { projectRoot: dir, planRun: plan({ ANTHROPIC_API_KEY: "test-key" }) });
    assert.deepEqual(seen, [{ providerId: "anthropic", model: "claude-haiku" }]);
    await runHook(JSON.stringify({ session_id: "b", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "dont show tokens" }), { projectRoot: dir, planRun: plan({ OPENROUTER_API_KEY: "test-key" }) });
    assert.equal(seen.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the grounding check is told that a yes to a shown question accepts it, with more asked in the same message", async () => {
  const provider = new FakeProvider(answer([...REQUIREMENTS.map((item) => ({ id: item.id, grounded: true, reason: "x" }))]));
  await checkGrounding({ prompt: "yeah sure, and check the other thing", requirements: REQUIREMENTS, model: "vendor/model", projectRoot: tmpdir(), provider });
  assert.match(provider.inputs[0]!.messages[0]!.content, /a yes to it .* asks for what it offered, also when the same message goes on/);
});

test("a message that changes an earlier to-do names the one it replaces; only a listed to-do and a kept new one count", async () => {
  const existing = [{ id: "dragon-place", description: "The dragon is a place." }, { id: "add-shop", description: "Add a shop." }];
  const requirements = [{ id: "dragon-boss", description: "The dragon is the boss." }, { id: "extra", description: "Invented." }];
  const reply = (replaces: unknown) => JSON.stringify({ results: [{ id: "dragon-boss", grounded: true, reason: "asked" }, { id: "extra", grounded: false, reason: "not asked" }], replaces });
  const check = async (replaces: unknown, withExisting = true) => {
    const provider = new FakeProvider(reply(replaces));
    const result = await checkGrounding({ prompt: "or no, the dragon is the boss", requirements, ...(withExisting ? { existing } : {}), model: "m", projectRoot: tmpdir(), provider });
    return { result, provider };
  };
  const { result, provider } = await check([
    { oldId: "dragon-place", newId: "dragon-boss", reason: "'the dragon is the boss'" },
    { oldId: "add-shop", newId: "extra", reason: "its replacement was dropped" },
    { oldId: "unknown", newId: "dragon-boss", reason: "not a to-do of this run" },
  ]);
  assert.deepEqual(result.replaced, [{ oldId: "dragon-place", newId: "dragon-boss", reason: "'the dragon is the boss'" }]);
  assert.match(provider.inputs[0]!.messages[0]!.content, /never what the assistant said/);
  assert.ok(JSON.stringify(provider.inputs[0]!.jsonSchema).includes("replaces"));
  const both = await checkGrounding({ prompt: "p", requirements: [requirements[0]!], existing, model: "m", projectRoot: tmpdir(), provider: new FakeProvider(JSON.stringify({ results: [{ id: "add-shop", grounded: true, reason: "still valid" }, { id: "dragon-boss", grounded: true, reason: "asked" }], replaces: [] })) });
  assert.deepEqual([both.status, both.kept], ["OK", ["dragon-boss"]], "a word about a to-do the run already has does not spoil the answer");
  assert.equal((await check("nonsense")).result.replaced, undefined, "a broken list replaces nothing");
  const fresh = await check([{ oldId: "dragon-place", newId: "dragon-boss", reason: "r" }], false);
  assert.equal(fresh.result.replaced, undefined, "a new run has nothing to replace");
  assert.ok(!JSON.stringify(fresh.provider.inputs[0]!.jsonSchema).includes("replaces"));
});

test("a grounding check without an answer is asked once more, and the first good answer counts", async () => {
  const good = { answer: answer(REQUIREMENTS.map((item) => ({ id: item.id, grounded: true, reason: "asked" }))), usage: { inputTokens: 1, outputTokens: 1 }, modelId: "m", providerId: "p" };
  const limits: number[] = [];
  const check = async (calls: Array<() => Promise<ModelCallResult>>) => {
    let asked = 0;
    const provider: ModelProvider = { id: "p", complete: (input) => { limits.push(input.timeoutMs); return calls[asked++]!(); } };
    const result = await checkGrounding({ prompt: "p", requirements: REQUIREMENTS, model: "m", projectRoot: tmpdir(), provider, askAgainAfterMs: 20 });
    return { status: result.status, asked };
  };
  const after = <T>(ms: number, value: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => { try { resolve(value()); } catch (error) { reject(error); } }, ms));
  const timedOut = () => { throw new Error("timed out"); };
  assert.deepEqual(await check([async () => good]), { status: "OK", asked: 1 }, "a quick answer is asked once");
  assert.deepEqual(await check([() => after(400, timedOut), async () => good]), { status: "OK", asked: 2 });
  assert.deepEqual(await check([() => after(60, () => good), () => after(30, timedOut)]), { status: "OK", asked: 2 }, "the first call may still answer");
  assert.ok(limits[2]! < limits[1]!, "the second question gets only the time that is left");
  assert.deepEqual(await check([() => after(40, timedOut), () => after(40, timedOut)]), { status: "FAILED", asked: 2 });
  assert.deepEqual(await check([async () => timedOut()]), { status: "FAILED", asked: 1 }, "a call that fails at once is not a slow one");
});

test("a joined message whose check failed keeps every to-do and says the user's newest message wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-clash-"));
  try {
    writeFileSync(join(dir, "notched.council.json"), JSON.stringify({
      schemaVersion: "notched.council/1", tier: "cheap",
      budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 },
      members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
    }));
    const council: CouncilResult = {
      status: "OK", requirements: [{ id: "dragon-boss", description: "The dragon is the boss.", checkMethod: "Read it.", mandatory: true }],
      members: [], calls: [], totals: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.0001, durationMs: 1 }, reasons: [],
    };
    const seen: string[] = [];
    const planner = (reply: string | Error) => createCouncilPlanner({
      dependencies: { getEnvironment: async () => ({ OPENROUTER_API_KEY: "test-key" }) },
      council: async (input) => { seen.push(input.context ?? ""); return council; },
      checkGrounding: async (input) => checkGrounding({ ...input, provider: new FakeProvider(reply) }),
    });
    const run = { runId: "r1", flowId: "f", sessionId: "s", startedAt: "2026-12-24T00:00:00.000Z", requirements: [{ id: "dragon-place", description: "The dragon is a place." }] } as unknown as Parameters<ReturnType<typeof planner>>[0];
    const context = { projectRoot: dir, stateDir: join(dir, ".notched", "claude-code"), message: 1 };
    const failed = await planner(new Error("timed out"))(run, "or no, the dragon is the boss", context);
    assert.equal(failed.replaces, undefined);
    assert.ok(failed.contextLines?.some((line) => /newest message wins.*OUT_OF_SCOPE with the user's words/.test(line)));
    assert.match(seen[0]!, /changes what a listed to-do asks for, plan one new to-do/);
    const ok = await planner(JSON.stringify({ results: [{ id: "dragon-boss", grounded: true, reason: "asked" }], replaces: [{ oldId: "dragon-place", newId: "dragon-boss", reason: "is the boss" }] }))(run, "or no, the dragon is the boss", context);
    assert.deepEqual(ok.replaces?.map(({ oldId, newId }) => [oldId, newId]), [["dragon-place", "dragon-boss"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
