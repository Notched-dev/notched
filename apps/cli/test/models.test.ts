import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyKindChange, describeSupervisorKinds, planKindChange, readSupervisorKinds } from "../src/models.js";

const SETTINGS = { schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/lite", budgets: { maxTotalTokens: 12000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 2000 }, maxDiffChars: 30000 };

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "notched-models-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  writeFileSync(join(home, "notched.supervisor.json"), `${JSON.stringify(SETTINGS, null, 2)}\n`);
  return { home, project, environment: { NOTCHED_HOME: home } };
}

test("notched models: shows each kind, sets one in the settings that apply, and keeps the rest of the file", async (t) => {
  const s = scratch(t);
  const view = (await readSupervisorKinds(s.project, s.environment))!;
  assert.equal(view.source, "machine");
  assert.match(describeSupervisorKinds(view).join("\n"), /strong {3}vendor\/lite \(not set; the Supervisor's own model\)/);

  const change = await planKindChange(s.project, "strong", "vendor/sol", s.environment);
  assert.deepEqual({ before: change.before, after: change.after }, { before: undefined, after: "vendor/sol" });
  assert.equal(readFileSync(join(s.home, "notched.supervisor.json"), "utf8").includes("kinds"), false, "planning writes nothing");
  await applyKindChange(change);
  const written = JSON.parse(readFileSync(join(s.home, "notched.supervisor.json"), "utf8"));
  assert.deepEqual(Object.keys(written), ["schemaVersion", "provider", "model", "kinds", "budgets", "maxDiffChars"], "kinds goes right after model; nothing else moves");
  assert.deepEqual(written.kinds, { strong: "vendor/sol" });
  assert.deepEqual(written.budgets, SETTINGS.budgets);
  assert.match(describeSupervisorKinds((await readSupervisorKinds(s.project, s.environment))!).join("\n"), /strong {3}vendor\/sol/);

  await applyKindChange(await planKindChange(s.project, "strong", undefined, s.environment));
  assert.equal("kinds" in JSON.parse(readFileSync(join(s.home, "notched.supervisor.json"), "utf8")), false, "clearing the last kind removes kinds");
});

test("notched models refuses an unknown kind, a model id the settings would reject, and a project's own file wins", async (t) => {
  const s = scratch(t);
  await assert.rejects(planKindChange(s.project, "smartest", "vendor/x", s.environment), /'smartest' is not a model kind/);
  await assert.rejects(planKindChange(s.project, "strong", "Not A Model!", s.environment), /would make .* invalid: kinds\.strong must be a provider model ID/);
  writeFileSync(join(s.project, "notched.supervisor.json"), JSON.stringify(SETTINGS));
  const change = await planKindChange(s.project, "fast", "vendor/tiny", s.environment);
  assert.equal(change.path, join(s.project, "notched.supervisor.json"), "the file that applies is the one changed");
});
