import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { projectProfileFileText } from "@notched/profiles";
import { readProfileFileSnapshot, writeProfileFileIfUnchanged } from "../src/profilePick.js";
import { initRepo } from "../../../scripts/test-repo.js";

const execFileAsync = promisify(execFile);
const repoRoot = resolve(process.cwd());
const cliEntry = join(repoRoot, "node_modules/tsx/dist/cli.mjs");

test("profile pick previews without writing, writes only with --yes, and refuses a stale file snapshot", async (t) => {
  const project = await mkdtemp(join(tmpdir(), "notched-profile-pick-cli-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  await mkdir(join(project, "src"), { recursive: true });
  await writeFile(join(project, "src/index.ts"), "export {};\n");
  initRepo(project);

  const preview = await execFileAsync(process.execPath, [cliEntry, "apps/cli/src/index.ts", "profile", "pick", "--project", project, "--write"], { cwd: repoRoot, encoding: "utf8" });
  assert.match(preview.stdout, /Recommended: notched\/core-general-light/);
  assert.match(preview.stdout, /Would write .*notched\.profile\.json/);
  await assert.rejects(readFile(join(project, "notched.profile.json")), { code: "ENOENT" });

  await execFileAsync(process.execPath, [cliEntry, "apps/cli/src/index.ts", "profile", "pick", "--project", project, "--write", "--yes"], { cwd: repoRoot, encoding: "utf8" });
  const profilePath = join(project, "notched.profile.json");
  const original = await readFile(profilePath, "utf8");
  const parsed = JSON.parse(original) as { schemaVersion: string; profileId: string; version: string; intensityId: string };
  assert.deepEqual(parsed, { schemaVersion: "notched.project-profile/1", profileId: "core", version: "1.0", intensityId: "light" });

  const strictText = projectProfileFileText({ profileId: "core", version: "1.0", intensityId: "strict" });
  await writeProfileFileIfUnchanged(project, original, strictText);
  assert.equal(await readFile(profilePath, "utf8"), strictText);

  const snapshot = await readProfileFileSnapshot(project);
  const changedByUser = `${strictText}\n`;
  await writeFile(profilePath, changedByUser);
  await assert.rejects(writeProfileFileIfUnchanged(project, snapshot, "replacement"), /changed since it was read/);
  assert.equal(await readFile(profilePath, "utf8"), changedByUser);
});
