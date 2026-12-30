import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalReceipt, LIMITATION_CODES, limitationCode, receiptEnvelopeV2FromLocal, verifyReceiptV2 } from "@notched/receipts";

const HASH = (digit: string) => `sha256:${digit.repeat(64)}`;

// One sentence per code, worded as Notched's writers word it. A new code needs a sample here.
const SAMPLES: Record<string, string> = {
  "changes-not-seen": "Notched could not see which files changed in this run: git could not be used here.",
  "requirements-self-reported": "Requirement results are self-reported by the builder; Notched did not verify them.",
  "pass-by-report-only": "Requirement 'req-a' is PASS by caller-reported evidence only; no configured passing check supports it.",
  "no-task-requirements": "This run has no Task Requirements; only the checks were gated.",
  "advisory-todos": "1 to-do was planned as guidance (this Profile intensity does not gate on them); the agent wrote no report on them.",
  "requirement-waived": "Requirement 'req-tests' was waived by the builder as out of scope: not needed.",
  "requirement-replaced": "Requirement 'dragon-place' was replaced by 'dragon-boss': a model judged that a later message of the user changed it, so the Gate did not ask for it.",
  "report-problem": "No requirement report found at .notched/claude-code/reports/run-1.json.",
  "prompt-not-recorded": "The prompt text is not recorded; the run identifies it by hash and length.",
  "planned-in-background": "Council planned this run in the background; its to-dos reached the agent 4.2 s after the prompt, so the agent's first actions were not planned.",
  "triage-said-no-change": "Council's triage judged this prompt as asking for no project change, but the run changed project files.",
  "checks-not-run": "This Profile does not run the project's checks at the stop.",
  "skipped-by-user": "The user left Notched out of this message, so nothing was planned, watched or checked.",
  "hook-missed": "Notched's own hook failed or ran out of time 2 times during this run (1 before a tool call, 1 after a tool call), so Notched did not watch those moments.",
  "checks-reused": "Not run again: 'unit'. It passed earlier on a byte-identical working tree (every project file the same, by git tree); the earlier PASS and log are reused. A change git does not see, such as installed dependencies or the environment, would not be noticed.",
  "tests-removed": "Test files were removed during this run, so the checks no longer cover what they tested: cart.test.js.",
  "tests-switched-off": "Tests were switched off during this run, so the checks no longer cover them: fewer tests than before in cart.test.js.",
  "checks-changed": "Check commands were changed or removed during this run, so the checks it ended with are not the ones it started with: test.",
  "weak-change-detection": "Git is only in repo/, so only changes there were compared; a change made through a command elsewhere in this folder is not seen, and guards that compare with git could not run.",
  "checks-detected": "The project has no notched.config.json, so Notched ran the checks it found in the project's own files: npm test.",
  "not-checked": "Not checked: nothing changed during this run.",
  "nothing-verified": "Nobody ran the project's checks for this run, and no result was verified.",
  "evidence-not-fetched": "Caller-reported evidence references are recorded but their source contents are not fetched.",
  "gate-unknown": "Gate UNKNOWN: check 'unit' did not finish.",
  "gate-fail": "Gate FAIL: check 'unit' failed.",
  "model-judgment": "Profile evaluators are model judgment over the evidence Notched sent; they cannot establish that the work is correct.",
  "claims-unconfirmed": "Supervisor could not confirm these PASS claims from the evidence (not blocking in this Profile): req-a.",
  "non-blocking-result": "Docs judge found a typo. (does not block in this Profile)",
  "check-matched-by-role": "This Profile's required check 'test' was matched to the project's 'test-suite', which runs the tests.",
  "step-skipped": "Stop step 'judge' did not run: it runs only when the checks passed.",
  "shared-working-tree": "In a shared working tree, other agents' changes during the run are in the same diff.",
  "evidence-shortened": "The review saw a shortened diff (60000 of 90000 characters).",
  "capability-unavailable": "Optional step 'trace' cannot use unavailable adapter capability 'agent.trace'.",
};

test("limitation codes: every code has a sample sentence that maps to it, and codes are unique stable ids", () => {
  const codes = LIMITATION_CODES.map((item) => item.code);
  assert.equal(new Set(codes).size, codes.length, "no code appears twice");
  assert.deepEqual(Object.keys(SAMPLES).sort(), [...codes].sort(), "a sample for every code, and no sample without a code");
  for (const code of codes) {
    assert.match(code, /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
    assert.equal(limitationCode(SAMPLES[code]!), code, SAMPLES[code]);
  }
});

test("limitation codes: receipts written before Desktop said Profile ('this edition') keep their codes", () => {
  assert.equal(limitationCode("This edition does not run the project's checks at the stop."), "checks-not-run");
  assert.equal(limitationCode("Docs judge found a typo. (does not block in this edition)"), "non-blocking-result");
  assert.equal(limitationCode("Supervisor could not confirm these PASS claims from the evidence (not blocking in this edition): req-a."), "claims-unconfirmed");
});

test("limitation codes: sentences 2.0 says with a field are dropped; an unknown sentence is 'other', never dropped", () => {
  assert.equal(limitationCode("Local receipt has no Notched server signature or attestation."), null);
  assert.equal(limitationCode("Stop-gate attempt 2 for Notched interception run run-1; earlier attempts have their own receipts."), null);
  assert.equal(limitationCode("Something no writer says yet."), "other");
});

test("the 2.0 writer: run id and attempt are fields, limitations carry codes, and the envelope verifies", async () => {
  const local = createLocalReceipt({
    runId: "run-5-attempt-2",
    execution: { startedAt: "2026-12-03T09:00:00.000Z", completedAt: "2026-12-03T09:01:00.000Z", agent: { id: "claude-code" }, adapter: { id: "claude-code", version: "0.1.0" }, runtimeVersion: "unknown" },
    profile: { id: "core", version: "1.1", intensityId: "strict", packageHash: HASH("c") },
    requirements: [],
    rules: [],
    evaluators: [],
    evidence: [],
    gate: { expected: [], verdict: "UNKNOWN", summary: "Gate UNKNOWN: nothing to check." },
    limitations: ["Local receipt has no Notched server signature or attestation.", "Stop-gate attempt 2 for Notched interception run run-5.", "The prompt text is not recorded; the run identifies it by hash and length."],
    steps: [],
  }).receipt;

  const parsed = receiptEnvelopeV2FromLocal(local, { previousReceipt: HASH("a") });
  assert.deepEqual(parsed.receipt.run, { id: "run-5", attempt: 2, previousReceipt: HASH("a") });
  const named = receiptEnvelopeV2FromLocal(local, { runId: "interception-5", attempt: 7, receiptId: "0f1e2d3c-4b5a-4968-8776-655443322110" });
  assert.deepEqual(named.receipt.run, { id: "interception-5", attempt: 7 });
  assert.equal(named.receipt.receiptId, "0f1e2d3c-4b5a-4968-8776-655443322110");

  assert.deepEqual(parsed.receipt.limitations, [{ code: "prompt-not-recorded", text: "The prompt text is not recorded; the run identifies it by hash and length." }]);
  assert.deepEqual(parsed.signatures, []);
  const result = await verifyReceiptV2(parsed);
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.verdictForReader, "UNKNOWN");
});

test("the 2.0 writer: added steps carry their calls, and mode follows where the steps ran", async () => {
  const local = createLocalReceipt({
    runId: "run-6",
    execution: { startedAt: "2026-12-04T09:00:00.000Z", completedAt: "2026-12-04T09:01:00.000Z", agent: { id: "claude-code" }, adapter: { id: "claude-code", version: "0.1.0" }, runtimeVersion: "unknown" },
    profile: { id: "core", version: "1.1", intensityId: "strict", packageHash: HASH("c") },
    requirements: [], rules: [], evaluators: [], evidence: [],
    gate: { expected: [], verdict: "UNKNOWN", summary: "Gate UNKNOWN: nothing to check." },
    limitations: [], steps: [],
  }).receipt;
  const step = (id: string, executor: "local" | "hosted", billing: { kind: "own-key"; costUsd: number } | { kind: "plan"; allowanceShare: number }) => ({
    id, kind: "council", executor, startedAt: "2026-12-04T09:00:00.000Z", completedAt: "2026-12-04T09:00:02.000Z", status: "PASS" as const,
    calls: [{ provider: "openrouter", model: "vendor/m", inputTokens: 10, outputTokens: 2, billing }],
  });

  const ownKey = receiptEnvelopeV2FromLocal(local, { steps: [step("council", "local", { kind: "own-key", costUsd: 0.0003 })] });
  assert.equal(ownKey.receipt.mode, "local");
  assert.deepEqual(ownKey.receipt.steps[0]!.calls![0]!.billing, { kind: "own-key", costUsd: 0.0003 });
  assert.equal((await verifyReceiptV2(ownKey)).valid, true);

  const both = receiptEnvelopeV2FromLocal(local, { steps: [step("council", "local", { kind: "own-key", costUsd: 0.0003 }), step("review", "hosted", { kind: "plan", allowanceShare: 0.001 })] });
  assert.equal(both.receipt.mode, "mixed", "a run whose steps ran in two places is mixed");
  const verified = await verifyReceiptV2(both);
  assert.equal(verified.valid, true, verified.reason);
  assert.equal(receiptEnvelopeV2FromLocal(local).receipt.mode, "local", "without steps the run's own mode stays");
});

test("limitation codes: older wordings keep their code, so receipts written before a rewording still filter", () => {
  assert.equal(limitationCode("3 to-do(s) were planned as guidance (this Profile intensity does not gate on them); the agent wrote no report on them."), "advisory-todos");
  assert.equal(limitationCode("2 to-dos were planned as guidance (this Profile intensity does not gate on them); the agent says: 2 PASS (caller-reported, not verified)."), "advisory-todos");
});
