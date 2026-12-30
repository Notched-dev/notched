import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { workingTreeFingerprint } from "@notched/adapter-claude-code";
import type { SupervisorResult } from "@notched/supervisor";
import { runFinalReview } from "../src/finalReview.js";
import { tickClaims, tickedTasks, ticksFromDiff } from "../src/tickedTasks.js";
import { initRepo } from "../../../scripts/test-repo.js";

const DIFF = [
  "diff --git a/specs/001-login/tasks.md b/specs/001-login/tasks.md",
  "--- a/specs/001-login/tasks.md",
  "+++ b/specs/001-login/tasks.md",
  "@@ -1,4 +1,4 @@",
  "-- [ ] T001 Create the login form in src/login.tsx",
  "+- [X] T001 Create the login form in src/login.tsx",
  "-- [x] T002 Already done before",
  "+- [x] T002 Already done before",
  "+- [x] Write the README section",
  "diff --git a/notes.md b/notes.md",
  "--- a/notes.md",
  "+++ b/notes.md",
  "+- [x] Not a task list",
].join("\n");

test("ticks: a box newly ticked in a tasks.md is a claim; one only moved, or in another file, is not", () => {
  const ticks = ticksFromDiff(DIFF);
  assert.deepEqual(ticks, [
    { id: "tick-t001", file: "specs/001-login/tasks.md", text: "T001 Create the login form in src/login.tsx" },
    { id: "tick-2", file: "specs/001-login/tasks.md", text: "Write the README section" },
  ]);
  const { requirements, claims } = tickClaims(ticks);
  assert.equal(requirements[0]!.description, "Task ticked done in specs/001-login/tasks.md: T001 Create the login form in src/login.tsx");
  assert.deepEqual(claims.map((claim) => `${claim.requirementId}:${claim.status}`), ["tick-t001:PASS", "tick-2:PASS"]);
});

test("ticks: read from git between the run's start and stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-ticks-"));
  try {
    initRepo(dir);
    mkdirSync(join(dir, "specs"));
    writeFileSync(join(dir, "specs", "tasks.md"), "- [ ] T010 Add the export button\n- [ ] T011 Add tests\n");
    const state = join(dir, ".notched-state");
    const atStart = await workingTreeFingerprint(dir, state);
    writeFileSync(join(dir, "specs", "tasks.md"), "- [x] T010 Add the export button\n- [ ] T011 Add tests\n");
    const atStop = await workingTreeFingerprint(dir, state);
    assert.deepEqual((await tickedTasks(dir, { atStart: atStart!, atStop: atStop! })).map((tick) => tick.id), ["tick-t010"]);
    assert.deepEqual(await tickedTasks(dir, {}), [], "no comparison, no ticks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ticks: a supported tick passes quietly; an unsupported one blocks and says plainly what it risks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-ticks-review-"));
  try {
    const { requirements, claims } = tickClaims(ticksFromDiff(DIFF));
    const fake = async (): Promise<SupervisorResult> => ({
      status: "OK",
      findings: [
        { requirementId: "tick-t001", claimStatus: "PASS", status: "SUPPORTED", reason: "src/login.tsx adds the form.", evidenceRefs: [] },
        { requirementId: "tick-2", claimStatus: "PASS", status: "UNVERIFIED", reason: "The diff has no README change.", evidenceRefs: [] },
      ],
      calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 }, evidenceTruncated: false, reasons: [],
    });
    const outcome = await runFinalReview({
      projectRoot: dir, stateDir: join(dir, "state"), runId: "run-1", attempt: 1, blockOn: "unverified", ticks: true,
      requirements, claims, checkRuns: [], events: [], workingTree: {}, review: fake as never,
    });
    assert.equal(outcome.reasons.length, 1, "only the unsupported tick holds the stop");
    assert.match(outcome.reasons[0]!, /A task is ticked done, but nothing in this run's changes or checks shows it: specs\/001-login\/tasks\.md: Write the README section/);
    assert.match(outcome.reasons[0]!, /whoever|costs more to find/, "it says what an unchecked tick risks, not only that a check failed");
    assert.match(outcome.reasons[0]!, /or untick it\./);
    assert.doesNotMatch(outcome.reasons.join(" "), /T001/, "the supported tick is not a reason");
    assert.deepEqual(outcome.evaluators.planned.map((plan) => plan.id), ["supervisor-ticks-contradictions", "supervisor-ticks-verification"], "its own evaluators, beside the claims review's");
    assert.equal(outcome.evaluators.results.find((item) => item.id === "supervisor-ticks-verification")!.result.status, "UNKNOWN");

    const failed = await runFinalReview({
      projectRoot: dir, stateDir: join(dir, "state"), runId: "run-2", attempt: 1, blockOn: "unverified", ticks: true,
      requirements, claims, checkRuns: [], events: [], workingTree: {},
      review: (async () => ({ status: "SKIPPED", findings: [], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 }, evidenceTruncated: false, reasons: ["No key."] })) as never,
    });
    assert.deepEqual(failed.reasons, [], "a review that could not run does not hold the stop for ticks no Profile asked about");
    assert.ok(failed.evaluators.results.every((item) => item.result.status === "UNKNOWN" && item.result.required === false));
    assert.ok(failed.limitations.some((line) => /could not check the tasks ticked done/.test(line)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
