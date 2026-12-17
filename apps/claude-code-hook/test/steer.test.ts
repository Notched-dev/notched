import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SuperviseContext } from "@notched/adapter-claude-code";
import { createJevProbe } from "../src/jevProbe.js";
import { buildEvidence, createSteering, readSteerState, STEER_RULE, WATCH_RULE, type SteerLook } from "../src/steer.js";

function context(dir: string, overrides: Partial<SuperviseContext> = {}): SuperviseContext {
  return {
    event: "PostToolUse", projectRoot: dir, stateDir: join(dir, "state"), tool: "Edit", toolInput: {}, path: "src/cart.js", events: [],
    run: { runId: "run-1", requirements: [{ id: "codes", description: "Add discount codes to total()" }] } as never,
    ...overrides,
  };
}
const answer = (verdict: "fine" | "steer" | "stop", message = "", watch: string[] = []): SteerLook => async () => ({ verdict, message, watch, provider: "openrouter", model: "vendor/balanced", usage: { inputTokens: 900, outputTokens: 40 } });
const drift = { action: "nudge" as const, rule: "task-drift", message: "Supervisor (Jev): your recent tool calls do not look like work on the to-dos." };
const noDiff = async () => ({ diff: "+const CODES = {}", truncated: false });

test("an escalated quick-probe flag the model finds fine is dropped as a false alarm; steer replaces it with the model's advice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-steer-"));
  try {
    assert.deepEqual(await createSteering({ look: answer("fine"), diff: noDiff })(context(dir), drift), { action: "allow" });
    const steered = await createSteering({ look: answer("steer", "Keep the codes in src/cart.js; the new billing module is not needed.") , diff: noDiff })(context(dir), drift);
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
    const steer = createSteering({ look: answer("stop", "You are deleting the existing tests; restore them."), diff: noDiff });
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
    const steer = createSteering({ look, diff: noDiff });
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

test("no steering without to-dos, with a Profile's own supervisor-model block, past four looks, or for rules it does not escalate; a failed look keeps the flag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-steer-"));
  try {
    let looks = 0;
    const look: SteerLook = async () => { looks++; return { verdict: "fine", message: "", watch: [], provider: "openrouter", model: "m" }; };
    const steer = createSteering({ look, diff: noDiff });
    assert.deepEqual(await steer(context(dir, { run: { runId: "run-1", requirements: [] } as never }), drift), drift);
    assert.deepEqual(await steer(context(dir, { run: { runId: "run-1", requirements: [{ id: "a", description: "b" }], setup: { supervisorModel: { block: "x", escalateOn: [] } } } as never }), drift), drift);
    const churn = { action: "nudge" as const, rule: "edit-churn", message: "m" };
    assert.deepEqual(await steer(context(dir), churn), churn);
    assert.equal(looks, 0);
    for (let i = 0; i < 6; i++) await steer(context(dir), drift);
    assert.equal(looks, 4);
    const failing = createSteering({ look: async () => { throw new Error("HTTP 502"); }, diff: noDiff });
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
