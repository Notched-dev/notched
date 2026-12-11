import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateCouncilConfig } from "@notched/council";
import { validateSupervisorConfig } from "@notched/supervisor";
import { applyModelSource, modelFixes, modelSourceLabel, modelSourceOf, OWN_MODELS_BACKUP_FILE, planModelSource, profileSectionsFor, readModelSource } from "../src/modelSource.js";

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "notched-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { home, project, env: (keys: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NOTCHED_HOME: home, ...keys }) };
}
const write = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const OWN_COUNCIL = { schemaVersion: "notched.council/2", tier: "cheap", budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 }, members: [{ id: "judge", provider: "openrouter", model: "a/judge" }, { id: "pragmatist", provider: "openrouter", model: "a/p" }, { id: "visionary", provider: "openrouter", model: "a/v" }], triage: { confidenceThreshold: 0.8, models: [{ provider: "openrouter", model: "a/t" }] } };
const OWN_SUPERVISOR = { schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "a/s", budgets: { maxTotalTokens: 12000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 2000 } };

test("the source is judged by Council members and Supervisor; the quick check does not decide it", () => {
  const hosted = { members: [{ provider: "hosted" }], triage: { models: [{ provider: "openrouter" }] } };
  assert.equal(modelSourceOf(hosted, { provider: "hosted" }), "hosted");
  assert.equal(modelSourceOf(OWN_COUNCIL, OWN_SUPERVISOR), "own");
  assert.equal(modelSourceOf(hosted, OWN_SUPERVISOR), "mixed");
  assert.equal(modelSourceOf(undefined, undefined), "none");
  assert.equal(modelSourceLabel("own", OWN_COUNCIL, OWN_SUPERVISOR), "Your own keys (OpenRouter)");
  assert.equal(modelSourceLabel("mixed", hosted, OWN_SUPERVISOR), "Mixed: Notched Hosted and your own keys (OpenRouter)");
});

test("fixes say what each step lacks: Connect account for Hosted (a token; the address defaults to notched.dev), Add key for a provider", () => {
  const fixes = modelFixes({ members: [{ provider: "hosted" }] }, { provider: "anthropic" }, {});
  assert.deepEqual(fixes.map((fix) => [fix.provider, fix.kind, fix.action, fix.users.join("+")]), [["hosted", "hosted", "Connect account", "Council"], ["anthropic", "key", "Add Anthropic key", "Supervisor"]]);
  assert.deepEqual(fixes[0]!.variables, ["NOTCHED_HOSTED_TOKEN"]);
  assert.deepEqual(modelFixes({ members: [{ provider: "hosted" }] }, null, { NOTCHED_HOSTED_TOKEN: "t" }), [], "a token is enough");
});

test("switching to Hosted keeps the own-key settings, and switching back restores them exactly", async (t) => {
  const s = scratch(t);
  write(join(s.home, "notched.council.json"), OWN_COUNCIL);
  write(join(s.home, "notched.supervisor.json"), OWN_SUPERVISOR);
  write(join(s.home, "notched.models-auto.json"), { schema: "whatever" });
  const env = s.env({ OPENROUTER_API_KEY: "k" });

  const toHosted = await planModelSource("hosted", { environment: env, projectRoot: s.project });
  assert.equal(existsSync(join(s.home, OWN_MODELS_BACKUP_FILE)), false, "planning writes nothing");
  assert.ok(toHosted.backup, "the current own-key settings are kept");
  assert.deepEqual(toHosted.fixes.map((fix) => fix.action), ["Connect account"]);
  await applyModelSource(toHosted);
  const council = read(join(s.home, "notched.council.json"));
  const supervisor = read(join(s.home, "notched.supervisor.json"));
  assert.ok(validateCouncilConfig(council).config, validateCouncilConfig(council).errors.join(" "));
  assert.ok(validateSupervisorConfig(supervisor).config, validateSupervisorConfig(supervisor).errors.join(" "));
  assert.deepEqual(council.members.map((m: { provider: string; model: string }) => `${m.provider}/${m.model}`), ["hosted/strong", "hosted/balanced", "hosted/balanced"]);
  assert.deepEqual(council.budgets, OWN_COUNCIL.budgets, "budgets stay");
  assert.equal(supervisor.provider, "hosted");
  assert.equal(existsSync(join(s.home, "notched.models-auto.json")), false, "models stop following keys");
  assert.equal((await readModelSource(s.project, { environment: env })).source, "hosted");

  const again = await planModelSource("hosted", { environment: env, projectRoot: s.project });
  assert.equal(again.backup, undefined, "Hosted to Hosted does not overwrite the kept settings");

  await applyModelSource(await planModelSource("own", { environment: env, projectRoot: s.project }));
  assert.deepEqual(read(join(s.home, "notched.council.json")), OWN_COUNCIL);
  assert.deepEqual(read(join(s.home, "notched.supervisor.json")), OWN_SUPERVISOR);
});

test("back to own keys without kept settings uses the first own key here", async (t) => {
  const s = scratch(t);
  const plan = await planModelSource("own", { environment: s.env({ ANTHROPIC_API_KEY: "a" }), projectRoot: s.project });
  assert.equal((plan.supervisor as { provider: string }).provider, "anthropic");
  assert.deepEqual(plan.fixes, []);
});

test("the effective source: the project's files win, then a Profile's own settings, then the machine's", async (t) => {
  const s = scratch(t);
  write(join(s.home, "notched.council.json"), OWN_COUNCIL);
  write(join(s.home, "notched.supervisor.json"), OWN_SUPERVISOR);
  const env = s.env({ OPENROUTER_API_KEY: "k" });
  assert.deepEqual(await readModelSource(s.project, { environment: env }), { source: "own", label: "Your own keys (OpenRouter)", decidedBy: "machine", fixes: [] });

  const sections = await profileSectionsFor("hosted", { environment: env });
  mkdirSync(join(s.home, "profile-settings"));
  write(join(s.home, "profile-settings", "notched.general.json"), { schemaVersion: "notched.profile-settings/1", ...sections });
  const profile = await readModelSource(s.project, { environment: env, profileId: "notched.general" });
  assert.equal(profile.source, "hosted");
  assert.equal(profile.decidedBy, "profile");
  assert.deepEqual(profile.fixes.map((fix) => fix.action), ["Connect account"]);
  const plugin = await readModelSource(s.project, { environment: env, profileId: "notched.general", pluginVariables: ["NOTCHED_HOSTED_TOKEN", "NOTCHED_HOSTED_URL"] });
  assert.deepEqual(plugin.fixes, [], "settings the plugin holds count as present");

  write(join(s.project, "notched.supervisor.json"), OWN_SUPERVISOR);
  const project = await readModelSource(s.project, { environment: env, profileId: "notched.general" });
  assert.equal(project.decidedBy, "project", "a project's own file decides over the Profile's settings");
  assert.equal(project.source, "own");
});
