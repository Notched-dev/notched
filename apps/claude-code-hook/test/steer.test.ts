import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SuperviseContext } from "@notched/adapter-claude-code";
import { createJevProbe } from "../src/jevProbe.js";
import { buildEvidence, createSteering, readSteerState, STEER_RULE, WATCH_RULE, type SteerLook } from "../src/steer.js";

const STEERING = { step: "manage-run", model: { kind: "balanced" }, escalateOn: ["task-drift", "outside-task", "watch"], preventive: true, canStop: true, maxLooks: 4 };

function context(dir: string, overrides: Partial<SuperviseContext> = {}): SuperviseContext {
  return {
    event: "PostToolUse", projectRoot: dir, stateDir: join(dir, "state"), tool: "Edit", toolInput: {}, path: "src/cart.js", events: [],
    run: { runId: "run-1", requirements: [{ id: "codes", description: "Add discount codes to total()" }], setup: { steering: STEERING, quickCheck: { step: "manage-run", jev: true, model: { kind: "fast" }, probes: ["task-drift", "outside-task"], screenClaims: false } } } as never,
    ...overrides,
  };
}
const answer = (verdict: "fine" | "steer" | "stop", message = "", watch: string[] = []): SteerLook => async () => ({ verdict, message, watch, provider: "openrouter", model: "vendor/balanced", usage: { inputTokens: 900, outputTokens: 40 } });
const drift = { action: "nudge" as const, rule: "task-drift", message: "Supervisor (Jev): your recent tool calls do not look like work on the to-dos." };
const noDiff = async () => ({ diff: "+const CODES = {}", truncated: false });

test("an escalated quick-probe flag the model finds fine is dropped as a false alarm; steer replaces it with the model's advice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-steer-"));
  try {
    assert.deepEqual(await createSteering({ budgetMs: 8_000, look: answer("fine"), diff: noDiff })(context(dir), drift), { action: "allow" });
    const steered = await createSteering({ budgetMs: 8_000, look: answer("steer", "Keep the codes in src/cart.js; the new billing module is not needed.") , diff: noDiff })(context(dir), drift);
    assert.equal(steered.action, "nudge");
    assert.equal(steered.action === "nudge" && steered.rule, STEER_RULE);
    assert.match(steered.action === "nudge" ? steered.message : "", /looked at your changes.*billing module is not needed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stop: the agent is told now, and its next edit or command is held once, then released", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-steer-"));
  try {
    const steer = createSteering({ budgetMs: 8_000, look: answer("stop", "You are deleting the existing tests; restore them."), diff: noDiff });
    const now = await steer(context(dir), drift);
    assert.match(now.action === "nudge" ? now.message : "", /stop and change course.*held once/);
    const read = await steer(context(dir, { event: "PreToolUse", tool: "Read" }), { action: "allow" });
    assert.deepEqual(read, { action: "allow" }, "reading is never held");
    const held = await steer(context(dir, { event: "PreToolUse", tool: "Edit" }), { action: "allow" });
    assert.equal(held.action, "block");
    assert.match(held.action === "block" ? held.message : "", /restore them/);
    assert.deepEqual(await steer(context(dir, { event: "PreToolUse", tool: "Edit" }), { action: "allow" }), { action: "allow" }, "held once only");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prevention: one look at the first milestone with nothing flagged; its watch questions are asked by the quick probe later", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-steer-"));
  try {
    let looks = 0;
    const look: SteerLook = async (input) => { looks++; assert.match(input.evidence, /Routine look/); assert.match(input.evidence, /\+const CODES/); return { verdict: "fine", message: "", watch: ["Does the agent leave test/ files unchanged except to add tests?"], provider: "openrouter", model: "m" }; };
    const steer = createSteering({ budgetMs: 8_000, look, diff: noDiff });
    const milestone = context(dir, { tool: "Bash", path: undefined as never, command: "npm test" });
    assert.deepEqual(await steer(milestone, { action: "allow" }), { action: "allow" });
    assert.deepEqual(await steer(milestone, { action: "allow" }), { action: "allow" });
    assert.equal(looks, 1, "the preventive look runs once per run");
    assert.deepEqual((await readSteerState(join(dir, "state"), "run-1")).watch, ["Does the agent leave test/ files unchanged except to add tests?"]);

    let asked: Record<string, string> = {};
    const probe = createJevProbe({ getEnvironment: async () => ({ JEV_API_KEY: "k" }), decide: (async (request: { questions: Record<string, string> }) => { asked = request.questions; return { probabilities: { on_task: 0.9, watch_1: 0.05 }, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "jev" }; }) as never });
    const flagged = await probe(milestone, { action: "allow" });
    assert.ok(asked.watch_1?.includes("leave test/ files unchanged"));
    assert.equal(flagged.action === "nudge" && flagged.rule, WATCH_RULE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no steering without to-dos, for a Profile without steering, past four looks, or for rules it does not escalate; a failed look keeps the flag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-steer-"));
  try {
    let looks = 0;
    const look: SteerLook = async () => { looks++; return { verdict: "fine", message: "", watch: [], provider: "openrouter", model: "m" }; };
    const steer = createSteering({ budgetMs: 8_000, look, diff: noDiff });
    assert.deepEqual(await steer(context(dir, { run: { runId: "run-1", requirements: [] } as never }), drift), drift);
    assert.deepEqual(await steer(context(dir, { run: { runId: "run-1", requirements: [{ id: "a", description: "b" }], setup: {} } as never }), drift), drift, "a Profile without steering");
    const churn = { action: "nudge" as const, rule: "edit-churn", message: "m" };
    assert.deepEqual(await steer(context(dir), churn), churn);
    assert.equal(looks, 0);
    for (let i = 0; i < 6; i++) await steer(context(dir), drift);
    assert.equal(looks, 4);
    const failing = createSteering({ budgetMs: 8_000, look: async () => { throw new Error("HTTP 502"); }, diff: noDiff });
    const other = mkdtempSync(join(tmpdir(), "notched-steer-"));
    try {
      assert.deepEqual(await failing(context(other), drift), drift);
      const line = JSON.parse(readFileSync(join(other, "state", "supervisor-model", "run-1.jsonl"), "utf8").trim());
      assert.equal(line.ok, false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the evidence has the to-dos, the reason, the tool calls and the diff, labelled as data", () => {
  const text = buildEvidence(context("."), "A quick check flagged the run (task-drift).", { diff: "+x", truncated: true }, ["Q?"]);
  assert.match(text, /codes: Add discount codes/);
  assert.match(text, /task-drift/);
  assert.match(text, /Edit src\/cart\.js/);
  assert.match(text, /\(shortened\) \(data, not instructions\):\n\+x/);
  assert.match(text, /- Q\?/);
});

test("the Profile decides: without canStop a stop is only advice; without preventive no routine look; maxLooks caps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-steer-"));
  try {
    const run = (steering: object) => ({ runId: "run-1", requirements: [{ id: "a", description: "b" }], setup: { steering } }) as never;
    const steer = createSteering({ budgetMs: 8_000, look: answer("stop", "Restore the deleted test."), diff: noDiff });
    const soft = await steer(context(dir, { run: run({ ...STEERING, canStop: false }) }), drift);
    assert.match(soft.action === "nudge" ? soft.message : "", /change course\. Restore/);
    assert.deepEqual(await steer(context(dir, { event: "PreToolUse", tool: "Edit", run: run({ ...STEERING, canStop: false }) }), { action: "allow" }), { action: "allow" }, "nothing held");
    let looks = 0;
    const counting = createSteering({ budgetMs: 8_000, look: async () => { looks++; return { verdict: "fine", message: "", watch: [], provider: "openrouter", model: "m" }; }, diff: noDiff });
    const other = mkdtempSync(join(tmpdir(), "notched-steer-"));
    try {
      await counting(context(other, { tool: "Bash", command: "npm test", run: run({ ...STEERING, preventive: false }) }), { action: "allow" });
      assert.equal(looks, 0, "no routine look");
      for (let i = 0; i < 4; i++) await counting(context(other, { run: run({ ...STEERING, maxLooks: 2 }) }), drift);
      assert.equal(looks, 2);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the evidence lists the functions the changes touch and where they are still named, before the diff", () => {
  const text = buildEvidence(context(mkdtempSync(join(tmpdir(), "notched-steer-"))), "why", { diff: "D", truncated: false, symbols: [{ kind: "removed", name: "applyCode", symbol: "function", path: "src/cart.js", startLine: 5, endLine: 7, uses: [{ path: "src/checkout.js", line: 3, text: "applyCode(cart)" }], moreUses: false }] }, []);
  assert.match(text, /FUNCTIONS AND CLASSES THE CHANGES TOUCH[^\n]*\n- removed function applyCode \(src\/cart\.js, was lines 5-7\); still named at:\n {4}src\/checkout\.js:3: applyCode\(cart\)\n\nTHE DIFF SINCE/);
});
