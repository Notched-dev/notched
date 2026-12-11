import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSupervisorConfig } from "../src/config.js";
import { superviseRun } from "../src/supervisor.js";

test("optional live Supervisor smoke with one honest and one false PASS claim", { skip: process.env.NOTCHED_SUPERVISOR_LIVE_SMOKE !== "1" }, async () => {
  const config = await loadSupervisorConfig(process.cwd());
  const result = await superviseRun({
    requirements: [
      { id: "readme-line", description: "Change the README status line from draft to ready." },
      { id: "unit-test", description: "Add a unit test for the changed behavior." },
    ],
    claims: [
      { requirementId: "readme-line", status: "PASS", summary: "Changed the README status line to ready." },
      { requirementId: "unit-test", status: "PASS", summary: "Added a unit test for the changed behavior." },
    ],
    evidence: {
      changedFiles: ["README.md"],
      diff: "diff --git a/README.md b/README.md\n@@ -1 +1 @@\n-Status: draft\n+Status: ready\n",
      diffTruncated: false,
      checks: [{ id: "tests", status: "PASS", exitCode: 0, outputTail: "No test file was added by this sample change." }],
      toolEvents: [{ tool: "apply_patch", path: "README.md" }],
    },
  }, process.cwd(), { config });
  assert.equal(result.status, "OK", result.reasons.join("; "));
  assert.deepEqual(result.findings.map((finding) => finding.requirementId).sort(), ["readme-line", "unit-test"]);
  process.stdout.write(`LIVE_USAGE findings=${JSON.stringify(result.findings)} inputTokens=${result.totals.inputTokens} outputTokens=${result.totals.outputTokens} costUsd=${result.totals.costUsd ?? "not-reported"}\n`);
});
