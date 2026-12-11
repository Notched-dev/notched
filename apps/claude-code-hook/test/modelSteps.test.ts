import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeCouncilRecord } from "@notched/adapter-claude-code";
import { councilSteps, messageCouncilRecordId, messageCouncilSteps, ownKeyCall, supervisorLookSteps } from "../src/modelSteps.js";

async function withState(fn: (stateDir: string) => Promise<void>): Promise<void> {
  const stateDir = mkdtempSync(join(tmpdir(), "notched-model-steps-"));
  try {
    await fn(stateDir);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
}

test("own-key calls keep what the provider reported and leave out what it did not", () => {
  assert.deepEqual(ownKeyCall({ provider: "jev", model: "jev-1", inputTokens: 5 }), { provider: "jev", model: "jev-1", inputTokens: 5, billing: { kind: "own-key" } });
  assert.deepEqual(ownKeyCall({ provider: "openrouter", model: "m", outputTokens: -1, costUsd: Number.NaN }), { provider: "openrouter", model: "m", billing: { kind: "own-key" } }, "nonsense numbers are dropped, not recorded");
});

test("Council's steps: triage, members and grounding in order from the run's start; no record gives none", () =>
  withState(async (stateDir) => {
    const run = { runId: "run-c", startedAt: "2026-12-04T10:00:00.000Z" };
    assert.deepEqual(await councilSteps(stateDir, run), []);
    await writeCouncilRecord(stateDir, {
      runId: "run-c", status: "UNKNOWN", requirements: [], members: [], reasons: ["one member failed"],
      calls: [{ memberId: "judge", attempt: 1, providerId: "openrouter", configuredModelId: "vendor/m", answeredModelId: "", inputTokens: 100, outputTokens: 10, durationMs: 1000 }],
      totals: { inputTokens: 100, outputTokens: 10, totalTokens: 110, durationMs: 1000 },
      grounding: { status: "OK", kept: [], dropped: [], providerId: "openrouter", configuredModelId: "vendor/g", inputTokens: 40, outputTokens: 4, costUsd: 0.00001, durationMs: 500 },
    });
    const steps = await councilSteps(stateDir, run);
    assert.deepEqual(steps.map((step) => [step.id, step.kind, step.status, step.startedAt, step.completedAt]), [
      ["council", "council", "UNKNOWN", "2026-12-04T10:00:00.000Z", "2026-12-04T10:00:01.000Z"],
      ["council-grounding", "grounding", "PASS", "2026-12-04T10:00:01.000Z", "2026-12-04T10:00:01.500Z"],
    ]);
    assert.equal(steps[0]!.calls![0]!.model, "vendor/m", "the configured model when the answer did not name one");
    assert.deepEqual(steps[1]!.calls![0]!.billing, { kind: "own-key", costUsd: 0.00001 });
  }));

test("Supervisor's looks: only those in the window, a failed look has no call, a broken line is skipped", () =>
  withState(async (stateDir) => {
    mkdirSync(join(stateDir, "supervisor-model"), { recursive: true });
    const entry = (at: string, ok: boolean) => JSON.stringify({ runId: "run-l", at, durationMs: 100, ...(ok ? { ok: true, provider: "openrouter", model: "vendor/look", usage: { inputTokens: 9, outputTokens: 1, costUsd: 0.000002 } } : { ok: false, reason: "no key" }) });
    writeFileSync(join(stateDir, "supervisor-model", "run-l.jsonl"), [entry("2026-12-04T10:00:01.000Z", true), "{broken", entry("2026-12-04T10:00:05.000Z", false), entry("2026-12-04T10:00:09.000Z", true), ""].join("\n"));
    const first = await supervisorLookSteps(stateDir, "run-l", "2026-12-04T10:00:06.000Z");
    assert.deepEqual(first.map((step) => `${step.status}:${step.calls?.length ?? 0}:${step.startedAt}`), ["PASS:1:2026-12-04T10:00:00.900Z", "UNKNOWN:0:2026-12-04T10:00:04.900Z"]);
    assert.deepEqual(first[0]!.calls![0], { provider: "openrouter", model: "vendor/look", inputTokens: 9, outputTokens: 1, durationMs: 100, billing: { kind: "own-key", costUsd: 0.000002 } });
    const later = await supervisorLookSteps(stateDir, "run-l", "2026-12-04T10:00:10.000Z", "2026-12-04T10:00:06.000Z");
    assert.deepEqual(later.map((step) => step.id), ["supervisor-look-1"], "a look already in an earlier receipt is not counted again");
    assert.deepEqual(await supervisorLookSteps(stateDir, "no-such-run", "2026-12-04T10:00:10.000Z"), []);
  }));

test("a message that joined the run has its own Council steps, from the message's time, in the first receipt after it", () =>
  withState(async (stateDir) => {
    const record = (runId: string) => writeCouncilRecord(stateDir, {
      runId, status: "OK", requirements: [], members: [], reasons: [],
      calls: [{ memberId: "judge", attempt: 1, providerId: "openrouter", configuredModelId: "vendor/m", answeredModelId: "vendor/m", inputTokens: 10, outputTokens: 1, durationMs: 1000 }],
      totals: { inputTokens: 10, outputTokens: 1, totalTokens: 11, durationMs: 1000 },
    });
    await record("run-m");
    await record(messageCouncilRecordId("run-m", 1));
    await record(messageCouncilRecordId("run-m", 2));
    const run = {
      runId: "run-m", startedAt: "2026-12-05T10:00:00.000Z",
      messages: [
        { at: "2026-12-05T10:01:00.000Z", sha256: "a", length: 1, requirementIds: [] },
        { at: "2026-12-05T10:05:00.000Z", sha256: "b", length: 1, requirementIds: [] },
      ],
    };
    assert.deepEqual((await councilSteps(stateDir, run)).map((step) => step.id), ["council"], "the run's own plan is untouched");
    const first = await messageCouncilSteps(stateDir, run, "2026-12-05T10:03:00.000Z");
    assert.deepEqual(first.map((step) => [step.id, step.startedAt]), [["council-message-1", "2026-12-05T10:01:00.000Z"]]);
    const second = await messageCouncilSteps(stateDir, run, "2026-12-05T10:09:00.000Z", "2026-12-05T10:03:00.000Z");
    assert.deepEqual(second.map((step) => step.id), ["council-message-2"], "message 1 was in the earlier receipt");
    assert.deepEqual(await messageCouncilSteps(stateDir, { runId: "run-x" }, "2026-12-05T10:09:00.000Z"), []);
  }));

test("calls on Notched Hosted are plan calls on a hosted step: a share of the allowance, no tokens or money; a step with both stays local", () =>
  withState(async (stateDir) => {
    const run = { runId: "run-h", startedAt: "2026-12-08T10:00:00.000Z" };
    await writeCouncilRecord(stateDir, {
      runId: "run-h", status: "OK", requirements: [], members: [], reasons: [],
      calls: [
        { memberId: "judge", attempt: 1, providerId: "hosted", configuredModelId: "strong", answeredModelId: "strong", allowanceShare: 0.01, durationMs: 800 },
        { memberId: "pragmatist", attempt: 1, providerId: "hosted", configuredModelId: "balanced", answeredModelId: "balanced", allowanceShare: 0.005, durationMs: 600 },
      ],
      totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, allowanceShare: 0.015, durationMs: 1000 },
      triage: { status: "UNCERTAIN", providerId: "hosted", configuredModelId: "fast", answeredModelId: "fast", allowanceShare: 0.001, costStatus: "NOT_REPORTED", durationMs: 200 },
      grounding: { status: "OK", kept: [], dropped: [], providerId: "openrouter", configuredModelId: "vendor/g", inputTokens: 40, outputTokens: 4, costUsd: 0.00001, durationMs: 500 },
    });
    const steps = await councilSteps(stateDir, run);
    assert.deepEqual(steps.map((step) => [step.id, step.executor]), [["council-triage", "hosted"], ["council", "hosted"], ["council-grounding", "local"]]);
    assert.deepEqual(steps[0]!.calls![0], { provider: "hosted", model: "fast", durationMs: 200, billing: { kind: "plan", allowanceShare: 0.001 } });
    assert.deepEqual(steps[1]!.calls!.map((call) => call.billing), [{ kind: "plan", allowanceShare: 0.01 }, { kind: "plan", allowanceShare: 0.005 }]);
    assert.ok(steps[1]!.calls!.every((call) => call.inputTokens === undefined && call.outputTokens === undefined));
    assert.deepEqual(steps[2]!.calls![0]!.billing, { kind: "own-key", costUsd: 0.00001 });
  }));
