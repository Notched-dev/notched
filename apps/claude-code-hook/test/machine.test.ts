import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hookProjectRoot, projectHasOwnNotchedHooks } from "../src/machine.js";
import { readSeenProjects } from "@notched/home";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const tsx = join(repo, "node_modules", "tsx", "dist", "cli.mjs");
const main = join(repo, "apps", "claude-code-hook", "src", "main.ts");

function runMain(dir: string, args: string[]) {
  const input = JSON.stringify({ session_id: "m", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "hello" });
  return spawnSync(process.execPath, [tsx, main, ...args], { cwd: dir, input, encoding: "utf8", windowsHide: true });
}

function projectWithOwnHooks(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), "notched-machine-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: 'node "x/apps/claude-code-hook/src/main.ts"' }] }] } }));
  return dir;
}

test("machine hooks step aside in a project with its own Notched hooks, so nothing runs twice", (t) => {
  const dir = projectWithOwnHooks(t);
  const result = runMain(dir, ["--machine"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(existsSync(join(dir, ".notched")), false, "no run was started");
});

test("without --machine, the project's own hooks run as usual", (t) => {
  const dir = projectWithOwnHooks(t);
  const result = runMain(dir, []);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /This prompt is Notched run/);
});

test("machine hooks run in a project without its own Notched hooks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notched-machine-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "my-formatter" }] }] } }));
  assert.equal(await projectHasOwnNotchedHooks(dir), false);
  assert.match(runMain(dir, ["--machine"]).stdout, /This prompt is Notched run/);
});

test("the project folder comes from the hook input", () => {
  assert.equal(hookProjectRoot(JSON.stringify({ cwd: "/p" })), "/p");
  assert.equal(hookProjectRoot("not json"), undefined);
});

test("machine hooks stay out of Notched's own folder (and the home folder and drive roots)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "notched-machine-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const input = JSON.stringify({ session_id: "m", hook_event_name: "UserPromptSubmit", cwd: home, prompt: "hello" });
  const result = spawnSync(process.execPath, [tsx, main, "--machine"], { cwd: home, input, encoding: "utf8", windowsHide: true, env: { ...process.env, NOTCHED_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(existsSync(join(home, ".notched")), false, "no run records were written");
});

test("a prompt in a project is noted in the machine's seen-projects index (folder and time only)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notched-machine-"));
  const home = mkdtempSync(join(tmpdir(), "notched-machine-index-"));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const input = JSON.stringify({ session_id: "m", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "a secret plan" });
  const result = spawnSync(process.execPath, [tsx, main, "--machine"], { cwd: dir, input, encoding: "utf8", windowsHide: true, env: { ...process.env, NOTCHED_HOME: home } });
  assert.equal(result.status, 0, result.stderr);
  const seen = await readSeenProjects({ NOTCHED_HOME: home });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.path, dir);
  assert.equal(readFileSync(join(home, "seen-projects.json"), "utf8").includes("secret"), false);
});

test("the step-aside check uses the session's project folder, not the shell's current folder (seen live)", (t) => {
  const dir = projectWithOwnHooks(t);
  mkdirSync(join(dir, "apps", "desktop"), { recursive: true });
  const sub = join(dir, "apps", "desktop");
  const input = JSON.stringify({ session_id: "m", hook_event_name: "UserPromptSubmit", cwd: sub, prompt: "hello" });
  const result = spawnSync(process.execPath, [tsx, main, "--machine"], { cwd: sub, input, encoding: "utf8", windowsHide: true, env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "", "the project's own hooks decide; the machine hooks stay quiet");
  assert.equal(hookProjectRoot(input, { CLAUDE_PROJECT_DIR: dir }), dir);
  assert.equal(hookProjectRoot(input, {}), sub, "without Claude Code's variable, the input's folder is the fallback");
});
