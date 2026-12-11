import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applySupervisorProfileSettings, loadSupervisorConfig, SUPERVISOR_CONFIG_FILE, type SupervisorConfig } from "../src/config.js";

const MACHINE: SupervisorConfig = {
  schemaVersion: "notched.supervisor/1",
  provider: "openrouter",
  model: "google/gemini-3.1-flash-lite",
  kinds: { strong: "anthropic/claude-sonnet-5.5" },
  budgets: { maxTotalTokens: 20000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 1200 },
  maxDiffChars: 50000,
};

test("a Profile's own Supervisor model goes over the machine's; budgets stay", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "notched-profile-settings-"));
  const project = join(home, "project");
  mkdirSync(join(home, "profile-settings"), { recursive: true });
  mkdirSync(project);
  writeFileSync(join(home, SUPERVISOR_CONFIG_FILE), JSON.stringify(MACHINE));
  writeFileSync(join(home, "profile-settings", "core.json"), JSON.stringify({ schemaVersion: "notched.profile-settings/1", supervisor: { model: "deepseek/deepseek-v4.1-flash-1017" } }));
  const before = process.env.NOTCHED_HOME;
  process.env.NOTCHED_HOME = home;
  t.after(() => { process.env.NOTCHED_HOME = before; });
  const own = await loadSupervisorConfig(project, { profileId: "core" });
  assert.equal(own.model, "deepseek/deepseek-v4.1-flash-1017");
  assert.deepEqual(own.kinds, MACHINE.kinds);
  assert.deepEqual(own.budgets, MACHINE.budgets);
  assert.equal((await loadSupervisorConfig(project, { profileId: "other" })).model, MACHINE.model);
});

test("a new provider needs a model and drops the machine's kinds unless it sets its own", () => {
  assert.match(applySupervisorProfileSettings(MACHINE, { provider: "openai" }).errors.join(" "), /model is required/);
  const moved = applySupervisorProfileSettings(MACHINE, { provider: "openai", model: "gpt-5.5-mini" }).config!;
  assert.equal(moved.provider, "openai");
  assert.equal(moved.kinds, undefined);
  assert.match(applySupervisorProfileSettings(MACHINE, { maxDiffChars: 1 }).errors.join(" "), /supervisor\.maxDiffChars is not permitted/);
});
