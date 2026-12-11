import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModelCallInput, ModelCallResult, ModelProvider } from "@notched/models";
import { runCouncil, type CouncilConfig } from "../src/index.js";
import { validateCouncilConfig } from "../src/config.js";

const budgets = { maxTotalTokens: 8000, maxCostUsd: 0.04, maxTimeMs: 10_000, maxOutputTokensPerCall: 1000 };
const requirements = JSON.stringify({ requirements: [{ id: "req-change", description: "Make the change.", checkMethod: "Run the tests." }] });

/** Records which prompts reached it; answers triage with a decision and everything else with one requirement. */
class Recorder implements ModelProvider {
  calls: string[] = [];
  constructor(readonly id: string, private readonly triageAnswer?: boolean) {}
  async complete(input: ModelCallInput): Promise<ModelCallResult> {
    const kind = input.jsonSchema?.name === "notched_council_triage" ? "triage" : /Personality: (\w+)/.exec(input.messages[0]?.content ?? "")?.[1] ?? "judge";
    this.calls.push(`${kind}:${input.model}`);
    if (kind === "triage") return { answer: JSON.stringify({ change_requested: this.triageAnswer ?? true }), usage: { inputTokens: 10, outputTokens: 1 }, modelId: input.model, providerId: this.id };
    // Like the real ones: only OpenRouter reports cost.
    return { answer: requirements, usage: { inputTokens: 50, outputTokens: 20, ...(this.id === "openrouter" ? { costUsd: 0.0001 } : {}) }, modelId: input.model, providerId: this.id };
  }
}

function config(value: unknown): CouncilConfig {
  const parsed = validateCouncilConfig(value);
  assert.ok(parsed.config, parsed.errors.join(" "));
  return parsed.config!;
}

test("an OpenAI member and an Anthropic judge plan together, each through its own provider", async () => {
  const openai = new Recorder("openai");
  const anthropic = new Recorder("anthropic");
  const value = config({
    schemaVersion: "notched.council/1", tier: "cheap", budgets,
    members: [{ id: "judge", provider: "anthropic", model: "claude-x" }, { id: "pragmatist", provider: "openai", model: "gpt-x" }, { id: "visionary", provider: "openai", model: "gpt-y" }],
  });
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), {
    config: value, getEnvironment: async () => ({ OPENAI_API_KEY: "k1", ANTHROPIC_API_KEY: "k2" }), providers: { openai, anthropic },
  });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  assert.deepEqual(openai.calls.sort(), ["Pragmatist:gpt-x", "Visionary:gpt-y"]);
  assert.ok(anthropic.calls.includes("Judge:claude-x"), "the judge proposes and merges through Anthropic");
  assert.ok(result.members.every((member) => member.status === "OK"));
  assert.equal(result.totals.costUsd, undefined, "these providers report no cost, so none is claimed");
});

test("a provider that does report cost (OpenRouter) still must, or the cost budget cannot be confirmed", async () => {
  const silent: ModelProvider = { id: "openrouter", async complete(input) { return { answer: requirements, usage: { inputTokens: 5, outputTokens: 5 }, modelId: input.model, providerId: "openrouter" }; } };
  const value = config({ schemaVersion: "notched.council/1", tier: "cheap", budgets, members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })) });
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), { config: value, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }), providers: { openrouter: silent } });
  assert.equal(result.status, "UNKNOWN");
  assert.match(result.reasons.join(" "), /cannot confirm its configured cost budget/);
});

test("a custom (OpenAI-compatible) model can do the quick check instead of Jev; Council still runs on its answer", async () => {
  const custom = new Recorder("custom", true);
  const openrouter = new Recorder("openrouter");
  const value = config({
    schemaVersion: "notched.council/2", tier: "cheap", budgets,
    members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
    triage: { confidenceThreshold: 0.85, models: [{ provider: "custom", model: "local-model" }] },
  });
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), {
    config: value, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k", NOTCHED_CUSTOM_BASE_URL: "http://localhost:1234/v1" }), providers: { custom, openrouter },
  });
  assert.equal(result.triage?.status, "UNCERTAIN");
  assert.equal(result.triage?.configuredModelId, "local-model");
  assert.match(result.triage!.reason!, /Custom \(OpenAI-compatible\) provides no calibrated triage probability/);
  assert.deepEqual(custom.calls, ["triage:local-model"]);
  assert.equal(result.status, "OK");
});

test("a missing key for one provider skips Council and names that provider", async () => {
  const value = config({
    schemaVersion: "notched.council/1", tier: "cheap", budgets,
    members: [{ id: "judge", provider: "anthropic", model: "claude-x" }, { id: "pragmatist", provider: "openai", model: "gpt-x" }, { id: "visionary", provider: "openai", model: "gpt-y" }],
  });
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), {
    config: value, getEnvironment: async () => ({ OPENAI_API_KEY: "k1" }), providers: { openai: new Recorder("openai"), anthropic: new Recorder("anthropic") },
  });
  assert.equal(result.status, "SKIPPED");
  assert.match(result.reasons.join(" "), /Missing provider key for: anthropic\./);
  assert.doesNotMatch(result.reasons.join(" "), /openai/);
});

test("the old form (Jev then OpenRouter) still tries Jev first and falls back to OpenRouter with the same words", async () => {
  const openrouter = new Recorder("openrouter", true);
  const value = config({
    schemaVersion: "notched.council/2", tier: "cheap", budgets,
    members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "openrouter", model: "vendor/model" })),
    triage: { confidenceThreshold: 0.85, jev: { model: "jev-latest" }, openrouter: { model: "vendor/triage" } },
  });
  assert.ok(value.triage && !value.triageModels, "kept in its original shape");
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), {
    config: value, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }), providers: { openrouter },
  });
  assert.equal(result.triage?.reason, "Jev key is unavailable.; OpenRouter provides no calibrated triage probability; full Council ran.", "same words as before the switch");
  assert.equal(openrouter.calls[0], "triage:vendor/triage");
  assert.equal(result.status, "OK");
});

test("on Notched Hosted, Council sends kinds with each step's purpose and totals the allowance share, not tokens or money", async () => {
  const purposes: string[] = [];
  const hosted: ModelProvider = { id: "hosted", async complete(input) {
    purposes.push(`${input.purpose}:${input.model}`);
    const triage = input.jsonSchema?.name === "notched_council_triage";
    return { answer: triage ? JSON.stringify({ change_requested: true }) : requirements, usage: { allowanceShare: triage ? 0.001 : 0.01 }, modelId: input.model, providerId: "hosted" };
  } };
  const own = new Recorder("openrouter");
  const value = config({
    schemaVersion: "notched.council/2", tier: "cheap", budgets,
    members: [{ id: "judge", provider: "hosted", model: "strong" }, { id: "pragmatist", provider: "hosted", model: "balanced" }, { id: "visionary", provider: "openrouter", model: "vendor/model" }],
    triage: { confidenceThreshold: 0.85, models: [{ provider: "hosted", model: "fast" }] },
  });
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), {
    config: value, getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: "ntch_x", NOTCHED_HOSTED_URL: "https://api.example.test/v1", OPENROUTER_API_KEY: "k" }), providers: { hosted, openrouter: own },
  });
  assert.equal(result.status, "OK", result.reasons.join(" "));
  assert.deepEqual(purposes.sort(), ["council-judge:strong", "council-member:balanced", "council-member:strong", "triage:fast"]);
  // Triage 0.001 + two Hosted proposals 0.01 each + the judge's merge 0.01.
  assert.equal(result.totals.allowanceShare, 0.031);
  assert.equal(result.triage?.allowanceShare, 0.001);
  assert.equal(result.triage?.inputTokens, undefined);
  // Tokens and money are the own key's (the OpenRouter visionary) only, and its cost is still known.
  assert.equal(result.totals.inputTokens, 50);
  assert.equal(result.totals.outputTokens, 20);
  assert.equal(result.totals.costUsd, 0.0001);
  const hostedCalls = result.calls.filter((call) => call.providerId === "hosted");
  assert.ok(hostedCalls.length === 3 && hostedCalls.every((call) => call.inputTokens === undefined && call.allowanceShare === 0.01));
});

test("Hosted settings must name a kind, since Hosted picks the model itself", () => {
  const parsed = validateCouncilConfig({ schemaVersion: "notched.council/1", tier: "cheap", budgets, members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "hosted", model: "google/gemini-3.1-flash-lite" })) });
  assert.equal(parsed.config, undefined);
  assert.match(parsed.errors.join(" "), /fast, balanced or strong on Notched Hosted/);
});

test("a used-up Hosted allowance makes Council UNKNOWN with the reason and the reset time, never a pass", async () => {
  const { HostedError } = await import("@notched/models");
  const hosted: ModelProvider = { id: "hosted", async complete() { throw new HostedError(402, "allowance-used", "This week's Notched Hosted allowance is used up. It resets at 2026-12-14T00:00:00Z.", "2026-12-14T00:00:00Z"); } };
  const value = config({ schemaVersion: "notched.council/1", tier: "cheap", budgets, members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "hosted", model: "balanced" })) });
  const result = await runCouncil({ prompt: "Add a feature." }, process.cwd(), { config: value, getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: "ntch_x", NOTCHED_HOSTED_URL: "https://api.example.test/v1" }), providers: { hosted } });
  assert.equal(result.status, "UNKNOWN");
  assert.match(result.reasons.join(" "), /Notched Hosted: This week's Notched Hosted allowance is used up\. It resets at 2026-12-14/);
});
