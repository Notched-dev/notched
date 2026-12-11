import assert from "node:assert/strict";
import { test } from "node:test";
import { councilSettingsFileText, validateCouncilConfig, validateCouncilSettings } from "../src/config.js";

const budgets = { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 };
const members = (provider: string) => ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider, model: "some/model" }));
const original = {
  schemaVersion: "notched.council/2", tier: "cheap", budgets, members: members("openrouter"),
  triage: { confidenceThreshold: 0.85, jev: { model: "jev-latest" }, openrouter: { model: "google/gemini-3.1-flash-lite" } },
};

test("an existing config stays valid for the runtime, and its settings read the triage as Jev then OpenRouter", () => {
  assert.ok(validateCouncilConfig(original).config);
  const settings = validateCouncilSettings(original).settings!;
  assert.deepEqual(settings.triage?.models.map((item) => item.provider), ["jev", "openrouter"]);
  assert.deepEqual(JSON.parse(councilSettingsFileText(settings)), original, "saved back in the original form");
});

test("settings accept any registry provider, including a normal model instead of Jev for triage", () => {
  const value = { ...original, members: members("anthropic"), triage: { confidenceThreshold: 0.9, models: [{ provider: "openai", model: "gpt-x" }] } };
  const settings = validateCouncilSettings(value).settings;
  assert.ok(settings, validateCouncilSettings(value).errors.join(" "));
  assert.equal(settings!.members[0]!.provider, "anthropic");
  assert.deepEqual(JSON.parse(councilSettingsFileText(settings!)).triage, { confidenceThreshold: 0.9, models: [{ provider: "openai", model: "gpt-x" }] });
});

test("the runtime accepts every registry provider; the Jev-then-OpenRouter pair keeps its original shape", () => {
  const result = validateCouncilConfig({ ...original, members: members("openai") });
  assert.deepEqual(result.errors, []);
  assert.ok(result.config!.members.every((member) => member.provider === "openai"));
  const custom = validateCouncilConfig({ ...original, triage: { confidenceThreshold: 0.9, models: [{ provider: "custom", model: "local-model" }] } });
  assert.deepEqual(custom.errors, []);
  assert.equal(custom.config!.triage, undefined);
  assert.deepEqual(custom.config!.triageModels, { confidenceThreshold: 0.9, models: [{ provider: "custom", model: "local-model" }] });
  const pair = validateCouncilConfig({ ...original, triage: { confidenceThreshold: 0.9, models: [{ provider: "jev", model: "jev-latest" }, { provider: "openrouter", model: "x/y" }] } });
  assert.deepEqual(pair.config!.triage, { confidenceThreshold: 0.9, jev: { model: "jev-latest" }, openrouter: { model: "x/y" } });
  assert.equal(pair.config!.triageModels, undefined);
});

test("unknown providers and malformed triage are rejected", () => {
  assert.match(validateCouncilSettings({ ...original, members: members("acme") }).errors.join(" "), /provider must be one of/);
  assert.match(validateCouncilSettings({ ...original, triage: { confidenceThreshold: 0.9, models: [] } }).errors.join(" "), /one or two models/);
});
