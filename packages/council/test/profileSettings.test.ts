import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyCouncilProfileSettings, COUNCIL_CONFIG_FILE, loadCouncilConfig, validateCouncilSettings } from "../src/config.js";

const MACHINE = {
  schemaVersion: "notched.council/2",
  tier: "cheap",
  budgets: { maxTotalTokens: 20000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokensPerCall: 1200 },
  members: [
    { id: "judge", provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
    { id: "pragmatist", provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
    { id: "visionary", provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
  ],
  triage: { confidenceThreshold: 0.85, jev: { model: "jev-1" }, openrouter: { model: "google/gemini-3.1-flash-lite" } },
};
const OWN_MEMBERS = [
  { id: "judge", provider: "openrouter", model: "anthropic/claude-sonnet-5.5" },
  { id: "pragmatist", provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
  { id: "visionary", provider: "openrouter", model: "google/gemini-3.1-flash-lite" },
];

/** A machine folder and an empty project, with NOTCHED_HOME pointed at the folder for the test. */
function setup(t: { after: (fn: () => void) => void }, profileFile?: unknown): { project: string; home: string } {
  const root = mkdtempSync(join(tmpdir(), "notched-profile-settings-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(join(home, "profile-settings"), { recursive: true });
  mkdirSync(project);
  writeFileSync(join(home, COUNCIL_CONFIG_FILE), JSON.stringify(MACHINE));
  if (profileFile !== undefined) writeFileSync(join(home, "profile-settings", "core.json"), JSON.stringify(profileFile));
  const before = process.env.NOTCHED_HOME;
  process.env.NOTCHED_HOME = home;
  t.after(() => { process.env.NOTCHED_HOME = before; });
  return { project, home };
}

test("a Profile's own Council models go over the machine's; budgets and the quick check stay", async (t) => {
  const { project } = setup(t, { schemaVersion: "notched.profile-settings/1", council: { members: OWN_MEMBERS } });
  const config = await loadCouncilConfig(project, { profileId: "core" });
  assert.equal(config.members.find((member) => member.id === "judge")?.model, "anthropic/claude-sonnet-5.5");
  assert.deepEqual(config.budgets, MACHINE.budgets);
  assert.equal(config.triage?.jev.model, "jev-1");
});

test("another Profile, or no Profile, gets the machine's settings", async (t) => {
  const { project } = setup(t, { schemaVersion: "notched.profile-settings/1", council: { members: OWN_MEMBERS } });
  for (const options of [{ profileId: "strict-review" }, {}]) {
    const config = await loadCouncilConfig(project, options);
    assert.equal(config.members[0]!.model, "google/gemini-3.1-flash-lite");
  }
});

test("a project's own file wins over the Profile's settings", async (t) => {
  const { project } = setup(t, { schemaVersion: "notched.profile-settings/1", council: { members: OWN_MEMBERS } });
  writeFileSync(join(project, COUNCIL_CONFIG_FILE), JSON.stringify({ ...MACHINE, members: MACHINE.members.map((member) => ({ ...member, model: "team/model" })) }));
  const config = await loadCouncilConfig(project, { profileId: "core" });
  assert.equal(config.members[0]!.model, "team/model");
});

test("a broken Profile settings file stops Council with the file named, instead of being skipped", async (t) => {
  const { project } = setup(t, { schemaVersion: "notched.profile-settings/1", council: { members: OWN_MEMBERS.slice(0, 2) } });
  await assert.rejects(loadCouncilConfig(project, { profileId: "core" }), /Invalid Council settings in .*core\.json/);
  const other = setup(t, { schemaVersion: "notched.profile-settings/9", council: {} });
  await assert.rejects(loadCouncilConfig(other.project, { profileId: "core" }), /schemaVersion/);
});

test("triage: null turns the quick check off, an object replaces it (threshold kept when not given)", () => {
  const base = validateCouncilSettings(MACHINE).settings!;
  assert.equal(applyCouncilProfileSettings(base, { triage: null }).settings?.triage, undefined);
  const own = applyCouncilProfileSettings(base, { triage: { models: [{ provider: "openrouter", model: "google/gemini-3.1-flash-lite" }] } }).settings!;
  assert.deepEqual(own.triage, { confidenceThreshold: 0.85, models: [{ provider: "openrouter", model: "google/gemini-3.1-flash-lite" }] });
  assert.match(applyCouncilProfileSettings(base, { budgets: {} }).errors.join(" "), /council\.budgets is not permitted/);
});
