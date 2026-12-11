import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import test from "node:test";
import { findConfigFile, isNonProjectFolder, machineNotchedPath, notchedHome, projectKey, readSeenProjects, recordProjectSeen, SEEN_PROJECTS_LIMIT } from "../src/index.js";

test("a project file wins over the per-machine one, which is used when the project has none", (t) => {
  const root = mkdtempSync(join(tmpdir(), "notched-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const env = { NOTCHED_HOME: home };
  assert.equal(notchedHome(env), home);
  assert.equal(findConfigFile(project, "notched.council.json", env), undefined);
  writeFileSync(join(home, "notched.council.json"), "{}");
  assert.deepEqual(findConfigFile(project, "notched.council.json", env), { path: join(home, "notched.council.json"), source: "machine" });
  writeFileSync(join(project, "notched.council.json"), "{}");
  assert.deepEqual(findConfigFile(project, "notched.council.json", env), { path: join(project, "notched.council.json"), source: "project" });
});

test("a folder with the config's name is not a config file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "notched-home-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "notched.council.json"));
  assert.equal(findConfigFile(root, "notched.council.json", { NOTCHED_HOME: join(root, "none") }), undefined);
});

test("project keys ignore trailing slashes and use forward slashes", () => {
  assert.equal(projectKey("/a/b/"), projectKey("/a/b"));
  assert.equal(projectKey("/a/b").includes("\\"), false);
});

test("the home folder, a drive or file-system root, and Notched's own folder are not projects; a folder inside home is", () => {
  const home = join(tmpdir(), "notched-user-home");
  const env = { NOTCHED_HOME: join(home, ".notched") };
  assert.equal(isNonProjectFolder(home, env, home), true);
  assert.equal(isNonProjectFolder(`${home}/`, env, home), true);
  assert.equal(isNonProjectFolder(join(home, ".notched"), env, home), true);
  assert.equal(isNonProjectFolder(join(home, ".notched", "library"), env, home), true);
  assert.equal(isNonProjectFolder(parse(home).root, env, home), true);
  assert.equal(isNonProjectFolder(join(home, "projects", "app"), env, home), false);
  assert.equal(isNonProjectFolder(join(home, ".notched-other"), env, home), false);
});

test("machine-level Notched paths: the user's Claude settings files and anything in Notched's folder", () => {
  const env = { CLAUDE_CONFIG_DIR: join(tmpdir(), "c"), NOTCHED_HOME: join(tmpdir(), "n") };
  assert.equal(machineNotchedPath(join(tmpdir(), "c", "settings.json"), env), "claude-user-settings");
  assert.equal(machineNotchedPath(join(tmpdir(), "c", "settings.local.json"), env), "claude-user-settings");
  assert.equal(machineNotchedPath(join(tmpdir(), "c", "projects", "x.jsonl"), env), undefined);
  assert.equal(machineNotchedPath(join(tmpdir(), "n", ".env.local"), env), "notched-home");
  assert.equal(machineNotchedPath(join(tmpdir(), "n-other", "x"), env), undefined);
});

test("the seen-projects index keeps one entry per project, newest first, and never fails the caller", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "notched-seen-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { NOTCHED_HOME: join(root, "home") };
  assert.deepEqual(await readSeenProjects(env), []);
  await recordProjectSeen(join(root, "a"), new Date("2026-11-30T10:00:00Z"), env);
  await recordProjectSeen(join(root, "b"), new Date("2026-11-30T11:00:00Z"), env);
  await recordProjectSeen(join(root, "a"), new Date("2026-11-30T12:00:00Z"), env);
  assert.deepEqual((await readSeenProjects(env)).map((item) => [item.path, item.lastRunAt]), [
    [join(root, "a"), "2026-11-30T12:00:00.000Z"],
    [join(root, "b"), "2026-11-30T11:00:00.000Z"],
  ]);
  writeFileSync(join(root, "home", "seen-projects.json"), "{broken");
  assert.deepEqual(await readSeenProjects(env), []);
  await recordProjectSeen(join(root, "c"), new Date(), env);
  assert.equal((await readSeenProjects(env)).length, 1, "a broken index is replaced, not fatal");
});

test("the seen-projects index keeps only the most recent projects", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "notched-seen-cap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { NOTCHED_HOME: join(root, "home") };
  const start = Date.parse("2026-01-01T00:00:00Z");
  for (let index = 0; index < SEEN_PROJECTS_LIMIT + 5; index += 1) await recordProjectSeen(join(root, `p${index}`), new Date(start + index * 60_000), env);
  const seen = await readSeenProjects(env);
  assert.equal(seen.length, SEEN_PROJECTS_LIMIT);
  assert.equal(seen[0]!.path, join(root, `p${SEEN_PROJECTS_LIMIT + 4}`));
  assert.equal(seen.some((item) => item.path === join(root, "p0")), false, "the oldest are dropped");
});
