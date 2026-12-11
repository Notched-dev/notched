import assert from "node:assert/strict";
import { test } from "node:test";
import { validateSupervisorConfig } from "../src/config.js";

const config = {
  schemaVersion: "notched.supervisor/1",
  provider: "openrouter",
  model: "google/gemini-2.5-flash-lite",
  budgets: { maxTotalTokens: 12_000, maxCostUsd: 0.05, maxTimeMs: 30_000, maxOutputTokens: 2_000 },
  maxDiffChars: 30_000,
};

test("Supervisor config accepts the strict OpenRouter schema", () => {
  assert.ok(validateSupervisorConfig(config).config);
});

test("Supervisor config rejects unknown fields, unsupported providers, and invalid limits", () => {
  assert.equal(validateSupervisorConfig({ ...config, extra: true }).config, undefined);
  assert.equal(validateSupervisorConfig({ ...config, provider: "jev" }).config, undefined);
  assert.equal(validateSupervisorConfig({ ...config, maxDiffChars: 0 }).config, undefined);
});

test("Supervisor accepts any provider that returns JSON, and refuses Jev, which answers yes/no only", async () => {
  const { validateSupervisorConfig } = await import("../src/config.js");
  const base = { schemaVersion: "notched.supervisor/1", model: "some/model", budgets: { maxTotalTokens: 12000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 2000 }, maxDiffChars: 30000 };
  for (const provider of ["openrouter", "openai", "anthropic", "google", "custom"]) assert.ok(validateSupervisorConfig({ ...base, provider }).config, provider);
  assert.match(validateSupervisorConfig({ ...base, provider: "jev" }).errors.join(" "), /answers yes\/no only/);
  assert.match(validateSupervisorConfig({ ...base, provider: "acme" }).errors.join(" "), /provider must be one of/);
});
