import assert from "node:assert/strict";
import { test } from "node:test";
import { isModelJudgment, readReceiptChecks } from "../src/runDetail.js";

test("a Profile evaluator's verdict in a receipt is marked as model judgment; checks and guards are not", () => {
  const checks = readReceiptChecks({
    verification: [
      { id: "test", status: "PASS", summary: "npm test passed." },
      { id: "profile-deps", status: "PASS", summary: "Dependencies unchanged since the run started." },
      { id: "profile-cause", status: "FAIL", summary: "Model judgment (vendor/strong) for 'cause': failed. The fix hides the symptom." },
    ],
  });
  assert.deepEqual(checks.map((check) => [check.id, check.judgment ?? false]), [["test", false], ["profile-deps", false], ["profile-cause", true]]);
});

test("a v2 edition's stop steps come from the receipt's evaluators: guards and required checks ran, evaluators are judgment", () => {
  const checks = readReceiptChecks({
    verification: [{ id: "test", status: "PASS", summary: "Notched ran check 'test' successfully." }],
    evaluators: [
      { id: "profile-checks", result: { id: "profile-checks", status: "PASS", summary: "Required check(s) passed: test.", evidenceRefs: [".notched/evidence/r/test.log"], required: true } },
      { id: "guard-scope-src", result: { id: "guard-scope-src", status: "FAIL", summary: "Guard src/**: 2 files changed outside it.", evidenceRefs: [".notched/claude-code/guards/r.attempt-1.scope.json"], required: true } },
      { id: "profile-acceptance-report", result: { id: "profile-acceptance-report", status: "PASS", summary: "Model judgment (vendor/m) for 'acceptance-report': passed.", evidenceRefs: [".notched/claude-code/evaluators/r.attempt-1.acceptance-report.json"], required: false } },
      { id: "test", result: { status: "PASS", summary: "duplicate of a verification entry" } },
      { id: "broken" },
    ],
  });
  assert.deepEqual(checks.map((check) => [check.id, check.status, check.judgment ?? false]), [
    ["test", "PASS", false],
    ["profile-checks", "PASS", false],
    ["guard-scope-src", "FAIL", false],
    ["profile-acceptance-report", "PASS", true],
  ]);
});

test("model judgment is told by what the evaluator wrote, not by the id", () => {
  assert.equal(isModelJudgment("Model judgment (m) for 'x': failed."), true);
  assert.equal(isModelJudgment("Evaluator 'x' could not run: no key."), true);
  assert.equal(isModelJudgment("Some verdict", [".notched/claude-code/evaluators/r.attempt-1.x.json"]), true);
  assert.equal(isModelJudgment("Required check(s) passed: test.", [".notched/evidence/r/test.log"]), false);
});
