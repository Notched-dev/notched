import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FlowNode } from "@notched/profiles";
import { EMPTY_DIFF, runEvaluator } from "../src/evaluator.js";

const SUPERVISOR = { schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/model", budgets: { maxTotalTokens: 8000, maxCostUsd: 0.02, maxTimeMs: 30000, maxOutputTokens: 800 }, maxDiffChars: 60000 };

test("a run git saw no change in tells the model that an empty diff is not a failure by itself", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notched-evaluator-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "notched.supervisor.json"), JSON.stringify(SUPERVISOR));
  const seen: string[] = [];
  const tree = `git-tree:${"a".repeat(40)}`;
  const result = await runEvaluator({
    node: { blockId: "acceptance-report", type: "evaluator", moment: "stop", prompt: { text: "Was every requirement met?" }, model: "strong", settings: {} } as unknown as FlowNode,
    projectRoot: dir,
    stateDir: join(dir, ".notched", "claude-code"),
    runId: "run-1",
    attempt: 1,
    checkRuns: [],
    claims: [{ requirementId: "target_complex_site", status: "PASS", summary: "Ran the app on the site and checked the screenshots." }],
    requirements: [{ id: "target_complex_site", description: "Run the app on a complex public site and check the screenshots." }],
    workingTree: { atStart: tree, atStop: tree },
    judge: async ({ evidence }) => {
      seen.push(evidence);
      return { verdict: "PASS", reason: "The run did what was asked.", model: "vendor/model" };
    },
  });
  assert.equal(result.status, "PASS");
  assert.equal(seen.length, 1);
  assert.ok(seen[0]!.includes(`DIFF OF THIS RUN:\n${EMPTY_DIFF}`), seen[0]);
  assert.match(EMPTY_DIFF, /not a failure by itself: some work asks for no change to files/);
  assert.match(seen[0]!, /THE AGENT SAYS \(its own report, not verified\):\n- target_complex_site: PASS/);
  assert.ok(seen[0]!.startsWith("WHAT THIS RUN WAS TO ACHIEVE (the planned requirements):\n- target_complex_site: Run the app on a complex public site"), "the model sees what was asked, first");
});

test("an evaluator block tells the judge which Profile step it serves, when the Profile and version are known", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notched-evaluator-step-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "notched.supervisor.json"), JSON.stringify(SUPERVISOR));
  const seen: unknown[] = [];
  const base = {
    node: { blockId: "acceptance-report", type: "evaluator", moment: "stop", prompt: { text: "Was every requirement met?" }, model: "strong", settings: {} } as unknown as FlowNode,
    projectRoot: dir, stateDir: join(dir, ".notched", "claude-code"), attempt: 1, checkRuns: [], claims: [], workingTree: {},
    judge: async ({ profileStep }: { profileStep?: unknown }) => { seen.push(profileStep); return { verdict: "PASS" as const, reason: "ok" }; },
  };
  await runEvaluator({ ...base, runId: "run-1", profileId: "general", profileVersion: "1.0" });
  await runEvaluator({ ...base, runId: "run-2", profileId: "general" });
  assert.deepEqual(seen[0], { profileId: "general", version: "1.0", step: "acceptance-report" });
  assert.equal(seen[1], undefined);
});
