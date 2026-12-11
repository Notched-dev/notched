import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { RunStore } from "@notched/adapter-claude-code";
import { recordProjectSeen } from "@notched/home";
import { createLocalReceipt, receiptEnvelopeV2FromLocal, type ReceiptV2 } from "@notched/receipts";
import { codedLimitations, receiptRoutes } from "../src/receiptsList.js";
import { call, makeHelpers, scratchProject, scratchWorld, type Scratch } from "./harness.js";

let world: Scratch;
let project: string;
let runId = "";
const HASH = (digit: string) => `sha256:${digit.repeat(64)}`;

type Step = ReceiptV2["steps"][number];
const step = (id: string, kind: string, startedAt: string, calls: NonNullable<Step["calls"]>): Step => ({ id, kind, executor: "local", startedAt, completedAt: startedAt, status: "PASS", calls });

/** A 2.0 receipt for one gate attempt, written as the hook writes it, with the given model-call steps. */
function receipt(attempt: number, steps: Step[], limitations: string[]) {
  const local = createLocalReceipt({
    runId: `${runId}-attempt-${attempt}`,
    execution: { startedAt: "2026-12-04T09:00:00.000Z", completedAt: `2026-12-04T09:0${attempt}:00.000Z`, agent: { id: "claude-code" }, adapter: { id: "claude-code", version: "0.1.0" }, runtimeVersion: "unknown" },
    profile: { id: "core", version: "1.1", intensityId: "standard", packageHash: HASH("c") },
    requirements: [], rules: [], evaluators: [], evidence: [],
    gate: { expected: [], verdict: "UNKNOWN", summary: "Gate UNKNOWN: fixture." },
    limitations,
    steps: [],
  }).receipt;
  return receiptEnvelopeV2FromLocal(local, { runId, attempt, steps });
}

before(async () => {
  world = scratchWorld();
  project = scratchProject(world, "calls");
  const stateDir = join(project, ".notched", "claude-code");
  const store = new RunStore(stateDir);
  const now = new Date(Date.now() - 10 * 60_000);
  runId = (await store.startRun("s", { sha256: "0".repeat(64), length: 5 }, now)).runId;
  const receipts = join(stateDir, "receipts");
  mkdirSync(receipts, { recursive: true });
  const one = receipt(1, [
    step("council-triage", "triage", "2026-12-04T09:00:00.000Z", [{ provider: "jev", model: "jev-1.14.0", inputTokens: 1000, outputTokens: 20, billing: { kind: "own-key" } }]),
    step("council", "council", "2026-12-04T09:00:01.000Z", [
      { provider: "openrouter", model: "vendor/m", inputTokens: 1200, outputTokens: 100, billing: { kind: "own-key", costUsd: 0.0004 } },
      { provider: "openrouter", model: "vendor/m", inputTokens: 1300, outputTokens: 120, billing: { kind: "own-key", costUsd: 0.0005 } },
    ]),
  ], ["The prompt text is not recorded; the run identifies it by hash and length.", "Gate FAIL: check 'unit' failed."]);
  const two = receipt(2, [
    step("profile-judge", "evaluator", "2026-12-04T09:02:00.000Z", [{ provider: "openrouter", model: "vendor/judge", inputTokens: 3000, outputTokens: 50, billing: { kind: "own-key", costUsd: 0.001 } }]),
  ], ["Profile evaluators are model judgment over the evidence Notched sent; they cannot establish that the work is correct."]);
  writeFileSync(join(receipts, `${runId}.attempt-1.receipt.json`), `${JSON.stringify(one, null, 2)}\n`);
  writeFileSync(join(receipts, `${runId}.attempt-2.receipt.json`), `${JSON.stringify(two, null, 2)}\n`);
  // A message the user sent while the agent was working joined the run and added one to-do.
  await store.addMessage("s", { sha256: "1".repeat(64), length: 3 }, new Date(now.getTime() + 30_000));
  await store.addMessagePlan(runId, { requirements: [{ id: "add-test", description: "Add a test." }] });
  await store.endActiveRun("s", "stopped", new Date(now.getTime() + 60_000), { blocks: 1, attempts: 2, lastVerdict: "PASS", reasons: [], receiptPath: `.notched/claude-code/receipts/${runId}.attempt-2.receipt.json` });
  await recordProjectSeen(project, now);
});

after(() => world.restore());

const report = async () => {
  const result = await call(receiptRoutes, makeHelpers(project, world.repo), "GET", `/api/receipts/one?project=${encodeURIComponent(project)}&runId=${runId}`);
  assert.equal(result.status, 200, result.raw);
  return result.body as { modelCalls: any; messages: Array<{ at: string; added: number }>; receipt: { limitations: Array<{ code: string; text: string }> } };
};

test("a run's page adds up the model calls of all its receipts: money only where the provider reported it", async () => {
  const { modelCalls } = await report();
  assert.deepEqual(modelCalls.steps.map((item: any) => `${item.attempt}:${item.kind}:${item.calls.length}`), ["1:triage:1", "1:council:2", "2:evaluator:1"], "Council from attempt 1, the evaluator from attempt 2, in time order");
  assert.equal(modelCalls.totals.calls, 4);
  assert.equal(modelCalls.totals.inputTokens, 6500);
  assert.equal(modelCalls.totals.ownKeyCalls, 4);
  assert.equal(modelCalls.totals.ownKeyCallsWithoutCost, 1, "Jev reported no cost: counted, not priced");
  assert.ok(Math.abs(modelCalls.totals.ownKeyCostUsd - 0.0019) < 1e-12);
  assert.equal(modelCalls.totals.planCalls, 0);
  assert.deepEqual([modelCalls.olderReceipts, modelCalls.unreadable], [0, []]);
});

test("the receipt's limitations come with their codes, and the list row carries them for the filter", async () => {
  const { receipt } = await report();
  assert.deepEqual(receipt.limitations.map((item) => item.code), ["model-judgment"]);
  const list = await call(receiptRoutes, makeHelpers(project, world.repo), "GET", `/api/receipts?period=7d&project=${encodeURIComponent(project)}`);
  const body = list.body as { rows: Array<{ runId: string; limitations: string[] }>; limitationMeanings: Record<string, string> };
  assert.deepEqual(body.rows.find((row) => row.runId === runId)?.limitations, ["model-judgment"]);
  assert.match(body.limitationMeanings["nothing-verified"] ?? "", /No check ran/);
});

test("a 1.x receipt's sentences are coded the way the 2.0 writer codes them; a field's sentence is left out", () => {
  assert.deepEqual(codedLimitations([
    "Local receipt has no Notched server signature or attestation.",
    "Nobody ran the project's checks for this run, and no result was verified.",
    "Something new.",
    { code: "gate-fail", text: "Gate FAIL: x." },
  ]), [
    { code: "nothing-verified", text: "Nobody ran the project's checks for this run, and no result was verified." },
    { code: "other", text: "Something new." },
    { code: "gate-fail", text: "Gate FAIL: x." },
  ]);
});

test("a receipt changed after it was written is not counted: its calls are left out and it is named", async () => {
  const file = join(project, ".notched", "claude-code", "receipts", `${runId}.attempt-1.receipt.json`);
  const original = readFileSync(file, "utf8");
  try {
    writeFileSync(file, original.replace('"costUsd": 0.0004', '"costUsd": 0.0001'));
    const { modelCalls } = await report();
    assert.deepEqual(modelCalls.steps.map((item: any) => item.kind), ["evaluator"]);
    assert.equal(modelCalls.unreadable.length, 1);
    assert.match(modelCalls.unreadable[0], /attempt-1\.receipt\.json$/);
  } finally {
    writeFileSync(file, original);
  }
});

test("the run page lists messages that joined the run while the agent worked, with how many to-dos each added", async () => {
  const { messages } = await report();
  assert.equal(messages.length, 1);
  assert.equal(messages[0]!.added, 1);
});
