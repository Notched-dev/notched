import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runHook } from "@notched/adapter-claude-code";
import type { CouncilInput, CouncilResult } from "@notched/council";
import { createCouncilPlanner } from "../src/plan.js";
import { MAX_PLANNING_MISSES, planningMissesText, recentPlanningMisses } from "../src/planningMisses.js";

function state() {
  const dir = mkdtempSync(join(tmpdir(), "notched-misses-"));
  const stateDir = join(dir, ".notched", "claude-code");
  mkdirSync(join(stateDir, "reports"), { recursive: true });
  mkdirSync(join(stateDir, "runs"), { recursive: true });
  const add = (runId: string, todos: Array<[string, string, string, string?]>, ageDays = 0) => {
    writeFileSync(join(stateDir, "runs", `${runId}.json`), JSON.stringify({ runId, requirements: todos.map(([id, description]) => ({ id, description })) }));
    const path = join(stateDir, "reports", `${runId}.json`);
    writeFileSync(path, JSON.stringify({ schema: "notched.claude-code.report/1", runId, results: todos.map(([id, , status, summary]) => ({ requirementId: id, status, summary: summary ?? "" })) }));
    const at = new Date(Date.now() - ageDays * 86_400_000);
    utimesSync(path, at, at);
  };
  return { dir, stateDir, add, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("Council's misses are the to-dos the agent reported OUT_OF_SCOPE: recent first, deduplicated, bounded, never this run's own", async () => {
  const s = state();
  try {
    s.add("old", [["a", "Write a migration guide.", "OUT_OF_SCOPE", "Not asked."]], 10);
    s.add("r1", [["b", "Add tests for the parser.", "PASS"], ["c", "Install the project's dependencies.", "OUT_OF_SCOPE", "Reinstall meant the hook."]], 2);
    s.add("r2", [["d", "Install the project's dependencies.", "OUT_OF_SCOPE", "Again."], ["e", "Explain the design in a doc.", "OUT_OF_SCOPE", "Only an answer was asked."]], 1);
    s.add("current", [["f", "This run's own to-do.", "OUT_OF_SCOPE"]], 0);
    const misses = await recentPlanningMisses(s.stateDir, { excludeRunId: "current" });
    assert.deepEqual(misses, [
      { description: "Install the project's dependencies.", reason: "Again." },
      { description: "Explain the design in a doc.", reason: "Only an answer was asked." },
    ]);
    assert.equal(planningMissesText(misses), "- Install the project's dependencies. (agent: Again.)\n- Explain the design in a doc. (agent: Only an answer was asked.)");
    for (let i = 0; i < 9; i++) s.add(`many-${i}`, [[`x${i}`, `Unasked thing ${i}.`, "OUT_OF_SCOPE"]], 0.5);
    assert.equal((await recentPlanningMisses(s.stateDir)).length, MAX_PLANNING_MISSES);
    assert.equal(planningMissesText([]), undefined);
    assert.deepEqual(await recentPlanningMisses(join(s.dir, "nowhere")), []);
  } finally {
    s.cleanup();
  }
});

test("the planner shows Council its recent misses, and can be told not to", async () => {
  const s = state();
  try {
    s.add("earlier", [["deps", "Install the project's dependencies.", "OUT_OF_SCOPE", "Reinstall meant the hook."]], 1);
    writeFileSync(join(s.dir, "notched.council.json"), JSON.stringify({
      schemaVersion: "notched.council/1", tier: "cheap",
      budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 },
      members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
    }));
    const inputs: CouncilInput[] = [];
    const council = async (input: CouncilInput): Promise<CouncilResult> => { inputs.push(input); return { status: "NOT_NEEDED", requirements: [], members: [], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 }, reasons: [] }; };
    await runHook(JSON.stringify({ session_id: "m", hook_event_name: "UserPromptSubmit", cwd: s.dir, prompt: "reinstall the hook" }), { projectRoot: s.dir, planRun: createCouncilPlanner({ council, grounding: false, conversation: false }) });
    assert.match(inputs[0]?.misses ?? "", /Install the project's dependencies\. \(agent: Reinstall meant the hook\.\)/);
    await runHook(JSON.stringify({ session_id: "n", hook_event_name: "UserPromptSubmit", cwd: s.dir, prompt: "reinstall the hook" }), { projectRoot: s.dir, planRun: createCouncilPlanner({ council, grounding: false, conversation: false, learnFromReports: false }) });
    assert.equal(inputs[1]?.misses, undefined);
  } finally {
    s.cleanup();
  }
});
