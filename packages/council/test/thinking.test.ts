import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelCallInput, ModelProvider, ProviderId } from "@notched/models";
import { COUNCIL_CONFIG_FILE, loadCouncilConfig, plannerThinkingPath, readPlannerThinking, runCouncil, writePlannerThinking, type CouncilConfig } from "../src/index.js";

const settings = (provider: ProviderId = "openrouter") => ({
  schemaVersion: "notched.council/1" as const,
  tier: "cheap" as const,
  budgets: { maxTotalTokens: 8000, maxCostUsd: 0.04, maxTimeMs: 10_000, maxOutputTokensPerCall: 1000 },
  members: (["judge", "pragmatist", "visionary"] as const).map((id) => ({ id, provider, model: `vendor/${id}` })),
});

async function plan(config: CouncilConfig, provider: ProviderId = "openrouter") {
  const sent: ModelCallInput[] = [];
  const fake: ModelProvider = {
    id: provider,
    complete: async (input) => {
      sent.push(input);
      return { answer: JSON.stringify({ requirements: [{ id: "a", description: "Change it.", checkMethod: "Run the tests." }] }), usage: { inputTokens: 10, outputTokens: 5, ...(provider === "openrouter" ? { costUsd: 0.0001 } : {}) }, modelId: input.model, providerId: provider };
    },
  };
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), { config, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", OPENAI_API_KEY: "k" }), providers: { [provider]: fake } });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  return { sent, result };
}

test("low thinking reaches the planning members only, and the record says so; without it nothing changes", async () => {
  const low = await plan({ ...settings(), thinking: "low" });
  assert.deepEqual(low.sent.map((input) => [input.model, input.thinking]).sort(), [["vendor/judge", undefined], ["vendor/judge", undefined], ["vendor/pragmatist", "low"], ["vendor/visionary", "low"]]);
  assert.deepEqual(low.result.calls.filter((call) => call.thinking === "low").map((call) => call.memberId).sort(), ["pragmatist", "visionary"]);

  const usual = await plan(settings());
  assert.ok(usual.sent.every((input) => !("thinking" in input)));
  assert.ok(usual.result.calls.every((call) => !("thinking" in call)));
});

test("a provider that is not told about thinking is not recorded as thinking low", async () => {
  const { sent, result } = await plan({ ...settings("openai"), thinking: "low" }, "openai");
  assert.ok(sent.every((input) => !("thinking" in input)));
  assert.ok(result.calls.every((call) => !("thinking" in call)));
});

test("the choice is this machine's own, on top of a project's settings file, and anything unclear is normal", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-thinking-"));
  const before = process.env.NOTCHED_HOME;
  process.env.NOTCHED_HOME = join(root, "home");
  try {
    writeFileSync(join(root, COUNCIL_CONFIG_FILE), JSON.stringify(settings()));
    assert.equal(await readPlannerThinking(), "normal");
    assert.ok(!("thinking" in (await loadCouncilConfig(root))));
    await writePlannerThinking("low");
    assert.equal((await loadCouncilConfig(root)).thinking, "low");
    for (const text of ["{ broken", JSON.stringify({ schema: "notched.thinking/1", planners: "lots" }), JSON.stringify({ planners: "low" })]) {
      writeFileSync(plannerThinkingPath(), text);
      assert.equal(await readPlannerThinking(), "normal", text);
    }
    await writePlannerThinking("low");
    await writePlannerThinking("normal");
    assert.ok(!("thinking" in (await loadCouncilConfig(root))));
  } finally {
    if (before === undefined) delete process.env.NOTCHED_HOME;
    else process.env.NOTCHED_HOME = before;
    rmSync(root, { recursive: true, force: true });
  }
});
