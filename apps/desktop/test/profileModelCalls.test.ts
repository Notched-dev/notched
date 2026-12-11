import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runHook } from "@notched/adapter-claude-code";
import { readUsageReport } from "../src/usage.js";

test("Usage counts the model calls a Profile's own blocks made: evaluators and looks, with their cost", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-profile-calls-"));
  try {
    mkdirSync(join(dir, ".git"));
    const started = await runHook(JSON.stringify({ session_id: "s", cwd: dir, hook_event_name: "UserPromptSubmit", prompt: "fix the bug" }), { projectRoot: dir, trackWorkingTree: false });
    const runId = started.record!.runId!;
    const state = join(dir, ".notched", "claude-code");
    mkdirSync(join(state, "evaluators"), { recursive: true });
    writeFileSync(join(state, "evaluators", `${runId}.attempt-1.cause.json`), JSON.stringify({ schema: "notched.claude-code.evaluator/1", runId, attempt: 1, block: "cause", verdict: "PASS", reason: "ok", model: "vendor/strong", provider: "openrouter", usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.002 } }));
    mkdirSync(join(state, "supervisor-model"), { recursive: true });
    writeFileSync(join(state, "supervisor-model", `${runId}.jsonl`), [
      { schema: "notched.claude-code.supervisor-model/1", runId, ok: true, rule: "repeat-without-change", block: "inspect", model: "vendor/balanced", provider: "openai", answer: "Read the log.", usage: { inputTokens: 300, outputTokens: 40 } },
      { schema: "notched.claude-code.supervisor-model/1", runId, ok: false, rule: "edit-churn", block: "inspect", reason: "it took longer than 6 s (the request was cancelled; the provider may still charge for it)" },
    ].map((line) => JSON.stringify(line)).join("\n"));
    const report = await readUsageReport(dir, "all");
    const paid = report.money.userPaid;
    assert.equal(paid.calls, 2, "the evaluator and the look that answered");
    assert.equal(paid.inputTokens, 1300);
    assert.equal(paid.reportedCostUsd, 0.002);
    assert.equal(paid.callsWithoutReportedCost, 1, "OpenAI does not report cost: counted as not reported, never $0");
    assert.equal(report.money.runsWithIncompleteCost, 1);
    assert.deepEqual(report.money.byProvider.map((row) => row.key).sort(), ["openai", "openrouter"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
