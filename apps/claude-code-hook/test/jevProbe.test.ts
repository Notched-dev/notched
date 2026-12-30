import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SuperviseContext } from "@notched/adapter-claude-code";
import type { jevDecisions } from "@notched/models";
import { HostedError } from "@notched/models";
import { createJevProbe, isMilestone, JEV_PROBE_RULE, newArea, OUTSIDE_TASK_RULE, type ProbeDecider } from "../src/jevProbe.js";

const CHECKER = { step: "manage-run", jev: true, model: { kind: "fast" }, probes: ["task-drift", "outside-task"], screenClaims: false };

function context(dir: string, overrides: Partial<SuperviseContext> = {}): SuperviseContext {
  return {
    event: "PostToolUse", projectRoot: dir, stateDir: join(dir, "state"), tool: "Bash", toolInput: {}, command: "npm test", events: [],
    run: { runId: "run-1", requirements: [{ id: "codes", description: "Add discount codes to total()" }], setup: { quickCheck: CHECKER } } as never,
    ...overrides,
  };
}
const withKey = async () => ({ JEV_API_KEY: "test-key" });
const answering = (probability: number): typeof jevDecisions => async () => ({ probabilities: { on_task: probability }, usage: { inputTokens: 300, outputTokens: 5 }, modelId: "jev-1.14.0" });

test("milestones: a check command, or every sixth file edit; never before a tool runs", () => {
  const dir = ".";
  assert.equal(isMilestone(context(dir)), true);
  assert.equal(isMilestone(context(dir, { command: "pnpm -s typecheck" })), true);
  assert.equal(isMilestone(context(dir, { command: "ls" })), false);
  assert.equal(isMilestone(context(dir, { event: "PreToolUse" })), false);
  const edit = { event: "PostToolUse" as const, tool: "Edit", path: "a.js" };
  assert.equal(isMilestone(context(dir, { tool: "Edit", path: "a.js", command: "", events: Array(4).fill(edit) })), false);
  assert.equal(isMilestone(context(dir, { tool: "Edit", path: "a.js", command: "", events: Array(5).fill(edit) })), true);
});

test("a confident 'off task' is a nudge, recorded as a receipt step; on task or unsure changes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-jev-probe-"));
  try {
    const off = await createJevProbe({ getEnvironment: withKey, decide: answering(0.05) })(context(dir), { action: "allow" });
    assert.equal(off.action, "nudge");
    assert.equal(off.action === "nudge" && off.rule, JEV_PROBE_RULE);
    assert.match(off.action === "nudge" ? off.message : "", /'codes'/);
    for (const probability of [0.9, 0.5, 0.4]) {
      assert.deepEqual(await createJevProbe({ getEnvironment: withKey, decide: answering(probability) })(context(dir), { action: "allow" }), { action: "allow" });
    }
    const lines = readFileSync(join(dir, "state", "supervisor-model", "run-1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 4);
    assert.equal(lines[0].provider, "jev");
    assert.equal(lines[0].ok, true);
    assert.deepEqual(lines[0].probabilities, { on_task: 0.05 });
    assert.deepEqual(lines[0].nudged, ["task-drift"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no probe without any key, without to-dos, off a milestone, or when a rule already spoke; a failed call changes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-jev-probe-"));
  try {
    let calls = 0;
    const decide: typeof jevDecisions = async () => { calls++; throw new Error("Jev request failed (HTTP 529)."); };
    const nudge = { action: "nudge" as const, rule: "edit-churn", message: "m" };
    assert.deepEqual(await createJevProbe({ getEnvironment: async () => ({}), decide })(context(dir), { action: "allow" }), { action: "allow" });
    assert.deepEqual(await createJevProbe({ getEnvironment: withKey, decide })(context(dir, { run: { runId: "run-1", requirements: [] } as never }), { action: "allow" }), { action: "allow" });
    assert.deepEqual(await createJevProbe({ getEnvironment: withKey, decide })(context(dir, { command: "ls" }), { action: "allow" }), { action: "allow" });
    assert.deepEqual(await createJevProbe({ getEnvironment: withKey, decide })(context(dir), nudge), nudge);
    assert.equal(calls, 0);
    assert.deepEqual(await createJevProbe({ getEnvironment: withKey, decide })(context(dir), { action: "allow" }), { action: "allow" });
    assert.equal(calls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first edit in a new folder asks whether the file is needed; a clear no is an outside-task nudge, from the fallback model without a Jev key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-jev-probe-"));
  try {
    const earlier = [{ event: "PostToolUse" as const, tool: "Edit", path: "src/cart.js" }] as never[];
    assert.equal(newArea(context(dir, { tool: "Edit", path: "src/other.js", command: "", events: earlier })), undefined, "same folder");
    assert.equal(newArea(context(dir, { tool: "Edit", path: ".notched/claude-code/reports/r.json", command: "", events: earlier })), undefined, "Notched's own files");
    assert.equal(newArea(context(dir, { tool: "Edit", path: "billing/invoice.js", command: "", events: earlier })), "billing/invoice.js");

    let asked: string[] = [];
    const fallback: ProbeDecider = async ({ questions }) => { asked = Object.keys(questions); return { probabilities: { file_needed: 0 }, provider: "openrouter", model: "vendor/fast", usage: { inputTokens: 200, outputTokens: 5 } }; };
    const probe = createJevProbe({ getEnvironment: async () => ({}), fallback });
    const out = await probe(context(dir, { tool: "Edit", path: "billing/invoice.js", command: "", events: earlier }), { action: "allow" });
    assert.deepEqual(asked, ["file_needed"]);
    assert.equal(out.action === "nudge" && out.rule, OUTSIDE_TASK_RULE);
    assert.match(out.action === "nudge" ? out.message : "", /billing\/invoice\.js.*quick model check|quick model check.*billing\/invoice\.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each probe rule nudges at most twice per run, then stops asking", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-jev-probe-"));
  try {
    let calls = 0;
    const decide = async () => { calls++; return { probabilities: { on_task: 0.01 }, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "jev" }; };
    const probe = createJevProbe({ getEnvironment: withKey, decide: decide as never });
    const results = [];
    for (let i = 0; i < 4; i++) results.push((await probe(context(dir), { action: "allow" })).action);
    assert.deepEqual(results, ["nudge", "nudge", "allow", "allow"]);
    assert.equal(calls, 2, "no call once the rule has used its nudges");
    assert.equal(JEV_PROBE_RULE, "task-drift");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signed in to Hosted with no Jev there: the probe asks the fast model instead, within the same tool call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-jev-probe-"));
  try {
    let modelAsked = 0;
    let hostedAsked = 0;
    const decide = async () => { hostedAsked++; throw new HostedError(503, "unavailable", "Jev is not available on Notched Hosted."); };
    const fallback: ProbeDecider = async () => { modelAsked++; return { probabilities: { on_task: 0 }, provider: "hosted", model: "fast", usage: { allowanceShare: 0.001 } }; };
    const probe = createJevProbe({ getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: "t" }), decide: decide as never, fallback });
    const out = await probe(context(dir), { action: "allow" });
    assert.equal(hostedAsked, 1, "Hosted is asked first; without this the test passed on code that never asked it");
    assert.equal(modelAsked, 1);
    assert.equal(out.action, "nudge");
    assert.match(out.action === "nudge" ? out.message : "", /quick model check/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Profile decides: no checker, no probe; only the probes it lists; jev: false asks its model kind, never Jev", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-jev-probe-"));
  try {
    let jevCalls = 0;
    const decide = (async () => { jevCalls++; return { probabilities: { on_task: 0.01 }, usage: {}, modelId: "jev" }; }) as never;
    const none = await createJevProbe({ getEnvironment: withKey, decide })(context(dir, { run: { runId: "run-1", requirements: [{ id: "a", description: "b" }] } as never }), { action: "allow" });
    assert.deepEqual(none, { action: "allow" });
    const onlyFiles = { ...CHECKER, probes: ["outside-task"] };
    await createJevProbe({ getEnvironment: withKey, decide })(context(dir, { run: { runId: "run-1", requirements: [{ id: "a", description: "b" }], setup: { quickCheck: onlyFiles } } as never }), { action: "allow" });
    assert.equal(jevCalls, 0, "a check command is a drift milestone, but this Profile asks no drift question");
    let modelCalls = 0;
    const fallback: ProbeDecider = async () => { modelCalls++; return { probabilities: { on_task: 1 }, provider: "openrouter", model: "m", usage: {} }; };
    await createJevProbe({ getEnvironment: withKey, decide, fallback })(context(dir, { run: { runId: "run-1", requirements: [{ id: "a", description: "b" }], setup: { quickCheck: { ...CHECKER, jev: false } } } as never }), { action: "allow" });
    assert.equal(jevCalls, 0);
    assert.equal(modelCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
