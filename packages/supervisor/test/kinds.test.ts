import assert from "node:assert/strict";
import { test } from "node:test";
import { supervisorModelFor, validateSupervisorConfig } from "../src/config.js";

const BASE = { schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/small", budgets: { maxTotalTokens: 8000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 800 }, maxDiffChars: 30000 };

test("a Profile's model kind maps to the Supervisor's kinds; a block's preferred model wins; unset kinds use the main model", () => {
  const { config, errors } = validateSupervisorConfig({ ...BASE, kinds: { strong: "vendor/large", balanced: "vendor/medium" } });
  assert.deepEqual(errors, []);
  const keys = { OPENROUTER_API_KEY: "k" };
  assert.deepEqual(supervisorModelFor(config!, { kind: "strong" }, keys), { provider: "openrouter", model: "vendor/large", why: "kind" });
  assert.deepEqual(supervisorModelFor(config!, { kind: "fast" }, keys), { provider: "openrouter", model: "vendor/small", why: "default" });
  assert.deepEqual(supervisorModelFor(config!, { kind: "strong", prefer: "vendor/exact" }, keys), { provider: "openrouter", model: "vendor/exact", why: "preferred" });
  assert.deepEqual(supervisorModelFor(config!, undefined, keys), { provider: "openrouter", model: "vendor/small", why: "default" });
  assert.equal(validateSupervisorConfig(BASE).config!.kinds, undefined, "no kinds stays no kinds");
});

test("kinds are checked: only fast, balanced and strong, each a model id", () => {
  assert.match(validateSupervisorConfig({ ...BASE, kinds: { huge: "vendor/x" } }).errors.join(" "), /kinds\.huge is not permitted/);
  assert.match(validateSupervisorConfig({ ...BASE, kinds: { strong: "Not A Model" } }).errors.join(" "), /kinds\.strong must be a provider model ID/);
  assert.match(validateSupervisorConfig({ ...BASE, kinds: "vendor/x" }).errors.join(" "), /kinds must be an object/);
});

test("a Profile's preferred model is never forced: it runs where the keys reach it, else the user's own model", () => {
  const anthropic = validateSupervisorConfig({ ...BASE, provider: "anthropic", model: "claude-own" }).config!;
  assert.deepEqual(supervisorModelFor(anthropic, { kind: "strong", prefer: "deepseek/deepseek-x" }, { ANTHROPIC_API_KEY: "a" }), { provider: "anthropic", model: "claude-own", why: "default", fellBack: true }, "OpenRouter-only model, no OpenRouter key");
  assert.deepEqual(supervisorModelFor(anthropic, { kind: "strong", prefer: "deepseek/deepseek-x" }, { ANTHROPIC_API_KEY: "a", OPENROUTER_API_KEY: "r" }), { provider: "openrouter", model: "deepseek/deepseek-x", why: "preferred" });
  assert.deepEqual(supervisorModelFor(anthropic, { prefer: "anthropic/claude-sonnet-5.5" }, { ANTHROPIC_API_KEY: "a" }), { provider: "anthropic", model: "claude-sonnet-5-5", why: "preferred" }, "OpenRouter's Anthropic name becomes Anthropic's own");
  assert.deepEqual(supervisorModelFor(anthropic, { prefer: "claude-sonnet-5-5" }, { ANTHROPIC_API_KEY: "a" }), { provider: "anthropic", model: "claude-sonnet-5-5", why: "preferred" }, "a bare name is the step's own provider's");
  assert.deepEqual(supervisorModelFor(anthropic, { prefer: "claude-sonnet-5-5" }, {}), { provider: "anthropic", model: "claude-own", why: "default", fellBack: true });
});
