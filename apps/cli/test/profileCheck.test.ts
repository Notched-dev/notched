import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { checkProfiles, describeProfileCheck } from "../src/profileCheck.js";

const candidate = (name: string) => JSON.parse(readFileSync(resolve("profiles", "stand-ins", name), "utf8")) as Record<string, unknown> & { blocks: Record<string, Record<string, unknown>> };

test("profile check: valid packages whose editions run pass; an invalid file and an edition that cannot run fail, with reasons", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "notched-profile-check-"));
  const project = mkdtempSync(join(tmpdir(), "notched-profile-check-project-"));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  writeFileSync(join(project, "notched.council.json"), "{}");
  writeFileSync(join(project, "notched.supervisor.json"), "{}");
  const good = candidate("feature-acceptance-first-1.1.json");
  writeFileSync(join(folder, "good.json"), JSON.stringify(good));
  const one = await checkProfiles(join(folder, "good.json"), project);
  assert.equal(one.ok, true, describeProfileCheck(one).join("\n"));
  assert.deepEqual(one.packages.map((item) => item.profileId), ["feature-acceptance-first"], "built-in Profiles are not part of the check");

  writeFileSync(join(folder, "low.json"), JSON.stringify({ ...good, id: "low-threshold", blocks: { ...good.blocks, triage: { ...good.blocks.triage, settings: { threshold: 0.3 } } } }));
  writeFileSync(join(folder, "broken.json"), JSON.stringify({ schemaVersion: "notched.profile/2", id: "broken" }));
  const all = await checkProfiles(folder, project);
  assert.equal(all.ok, false);
  assert.equal(all.invalid.length, 1);
  const text = describeProfileCheck(all).join("\n");
  assert.match(text, /INVALID broken\.json/);
  assert.match(text, /CAN'T RUN {3}candidate\/low-threshold-general-standard: .*threshold 0\.3/);
  assert.match(text, /runs {8}candidate\/feature-acceptance-first-general-standard/);
  const low = all.packages.find((item) => item.profileId === "low-threshold")!.editions[0]!;
  assert.deepEqual({ runs: low.runs, state: low.state }, { runs: false, state: "cannot-run" });
});

test("profile check on a machine without Council or Supervisor settings: valid editions need setup, they do not fail", async (t) => {
  // The test home (NOTCHED_HOME) is empty, and so is this project: no notched.council.json, no notched.supervisor.json.
  const folder = mkdtempSync(join(tmpdir(), "notched-profile-check-"));
  const bare = mkdtempSync(join(tmpdir(), "notched-profile-check-bare-"));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });
  const good = candidate("feature-acceptance-first-1.1.json");
  writeFileSync(join(folder, "good.json"), JSON.stringify(good));
  const one = await checkProfiles(join(folder, "good.json"), bare);
  assert.equal(one.ok, true, "a valid package is a pass on a bare machine");
  assert.equal(one.ready, false, "but it does not run here yet");
  assert.deepEqual(one.needsSettings, ["notched.council.json", "notched.supervisor.json"]);
  const edition = one.packages[0]!.editions.find((item) => item.editionId === "candidate/feature-acceptance-first-general-standard")!;
  assert.equal(edition.state, "needs-setup");
  assert.equal(edition.intensityId, "standard", "the short id an edition choice stores, which the live bench matches on");
  assert.equal(edition.runs, true, "runs means the hook can run it; needs-setup says what this machine lacks");
  assert.ok(edition.needsSettings?.includes("notched.council.json"));
  assert.match(edition.setupNote ?? "", /no notched\.council\.json/);
  assert.equal(edition.reason, undefined, "a setup gap is not a reason the edition cannot run");
  assert.ok((edition.notes ?? []).some((note) => /Council plans with this Profile's own members/.test(note)), "notes say what runs once set up");
  const text = describeProfileCheck(one).join("\n");
  assert.match(text, /needs setup candidate\/feature-acceptance-first-general-standard: valid; runs here once Council settings \(notched\.council\.json\)/);
  assert.doesNotMatch(text, /CAN'T RUN/);
  assert.match(text, /All valid, and the Claude Code hook can run every strictness level\. \d+ levels? needs? Council settings/);

  // A setup gap never hides a Profile problem: the threshold is checked as if the settings were there.
  writeFileSync(join(folder, "low.json"), JSON.stringify({ ...good, id: "low-threshold", blocks: { ...good.blocks, triage: { ...good.blocks.triage, settings: { threshold: 0.3 } } } }));
  const all = await checkProfiles(folder, bare);
  assert.equal(all.ok, false);
  const low = all.packages.find((item) => item.profileId === "low-threshold")!.editions[0]!;
  assert.equal(low.state, "cannot-run");
  assert.match(low.reason ?? "", /threshold 0\.3/);
  assert.equal(low.needsSettings, undefined);

  // With the settings in the project, the same package runs here and is ready.
  writeFileSync(join(bare, "notched.council.json"), "{}");
  writeFileSync(join(bare, "notched.supervisor.json"), "{}");
  const ready = await checkProfiles(join(folder, "good.json"), bare);
  assert.deepEqual({ ok: ready.ok, ready: ready.ready, needsSettings: ready.needsSettings }, { ok: true, ready: true, needsSettings: [] });
  assert.ok(ready.packages[0]!.editions.every((item) => item.state === "runs" && item.needsSettings === undefined));
});

test("profile check, v1: a mandatory step's missing settings need setup; an optional step's are skipped and it runs", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "notched-profile-check-"));
  const bare = mkdtempSync(join(tmpdir(), "notched-profile-check-bare-"));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });
  writeFileSync(join(folder, "core.json"), readFileSync(resolve("packages", "profiles", "library", "retired", "core-1.0.json"), "utf8"));
  const core = await checkProfiles(join(folder, "core.json"), bare);
  const byId = Object.fromEntries(core.packages[0]!.editions.map((item) => [item.editionId.split("-").at(-1), item]));
  assert.equal(byId.standard!.state, "runs", "Core Standard's Council and Supervisor steps are optional, so it runs (skipping them)");
  assert.equal(byId.strict!.state, "needs-setup");
  assert.deepEqual(byId.strict!.needsSettings, ["notched.supervisor.json"], "only the mandatory final review's settings are needed; the optional Council step is not");
  assert.deepEqual({ ok: core.ok, ready: core.ready }, { ok: true, ready: false });
});

test("profile check never passes what it did not check: other file names, empty folders, copies of built-ins", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "notched-profile-check-"));
  const empty = mkdtempSync(join(tmpdir(), "notched-profile-check-empty-"));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  });
  writeFileSync(join(folder, "candidate.profile"), JSON.stringify(candidate("feature-acceptance-first-1.1.json")));
  const named = await checkProfiles(join(folder, "candidate.profile"), empty);
  assert.deepEqual(named.packages.map((item) => item.profileId), ["feature-acceptance-first"], "a file not named .json is still checked");

  const none = await checkProfiles(empty, empty);
  assert.equal(none.ok, false, "an empty folder is not a pass");
  assert.match(describeProfileCheck(none).join("\n"), /nothing was checked/);

  writeFileSync(join(folder, "core.json"), readFileSync(resolve("packages", "profiles", "library", "retired", "core-1.0.json"), "utf8"));
  const core = await checkProfiles(join(folder, "core.json"), empty);
  assert.deepEqual(core.packages.map((item) => item.profileId), ["core"], "a copy of a built-in is checked, not hidden behind it");
});
