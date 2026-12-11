import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectProfileFileText, readEditionChoice, writeMachineProjectChoice } from "../src/index.js";

const STANDARD = { profileId: "core", version: "1.0", intensityId: "standard" };
const STRICT = { profileId: "core", version: "1.0", intensityId: "strict" };
const LIGHT = { profileId: "core", version: "1.0", intensityId: "light" };

function scratch(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "notched-choice-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  return { home, project, env: { NOTCHED_HOME: home } };
}

test("with nothing chosen anywhere there is no choice", async (t) => {
  const s = scratch(t);
  assert.deepEqual(await readEditionChoice(s.project, s.env), { state: "none" });
});

test("the machine default applies to every project, a machine choice for one project overrides it, and the project's own file wins", async (t) => {
  const s = scratch(t);
  writeFileSync(join(s.home, "notched.profile.json"), projectProfileFileText(STANDARD));
  let choice = await readEditionChoice(s.project, s.env);
  assert.equal(choice.state === "ok" && choice.source, "machine-default");
  assert.deepEqual(choice.state === "ok" && choice.selection, STANDARD);

  await writeMachineProjectChoice(s.project, STRICT, s.env);
  choice = await readEditionChoice(s.project, s.env);
  assert.equal(choice.state === "ok" && choice.source, "machine-project");
  assert.deepEqual(choice.state === "ok" && choice.selection, STRICT);
  // The project folder was not touched.
  assert.deepEqual((await import("node:fs")).readdirSync(s.project), []);

  writeFileSync(join(s.project, "notched.profile.json"), projectProfileFileText(LIGHT));
  choice = await readEditionChoice(s.project, s.env);
  assert.equal(choice.state === "ok" && choice.source, "project");
  assert.deepEqual(choice.state === "ok" && choice.selection, LIGHT);
});

test("a broken machine projects file is reported, never silently ignored, and is not overwritten", async (t) => {
  const s = scratch(t);
  writeFileSync(join(s.home, "projects.json"), "{not json");
  const choice = await readEditionChoice(s.project, s.env);
  assert.equal(choice.state, "invalid");
  await assert.rejects(writeMachineProjectChoice(s.project, STANDARD, s.env), /Not changing/);
});
