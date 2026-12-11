import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const hook = join(root, "apps", "claude-code-hook", "dist", "hook.mjs");

test("built hook honors a recorded blocking PreToolUse event and allows an ordinary command", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "notched-built-hook-"));
  const project = join(scratch, "project");
  const notchedHome = join(scratch, "notched-home");
  mkdirSync(project, { recursive: true });
  mkdirSync(notchedHome, { recursive: true });
  t.after(() => rmSync(scratch, { recursive: true, force: true }));

  const env = { ...process.env, NOTCHED_HOME: notchedHome, OPENROUTER_API_KEY: "", JEV_API_KEY: "" };
  const invoke = (event: object) => spawnSync(process.execPath, [hook, "--supervise"], { cwd: project, input: JSON.stringify(event), encoding: "utf8", env, windowsHide: true });
  const prompt = invoke({ session_id: "bundle-recorded-session", hook_event_name: "UserPromptSubmit", cwd: project, prompt: "recorded task" });
  assert.equal(prompt.status, 0, prompt.stderr);

  const blocked = invoke({ session_id: "bundle-recorded-session", hook_event_name: "PreToolUse", cwd: project, tool_name: "Bash", tool_input: { command: "git commit -m test --no-verify" } });
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.match(blocked.stderr, /skip-verification/);

  const allowed = invoke({ session_id: "bundle-recorded-session", hook_event_name: "PreToolUse", cwd: project, tool_name: "Bash", tool_input: { command: "git status --short" } });
  assert.equal(allowed.status, 0, allowed.stderr);
});

test("built hook records a crash with its build hash, keeps the prompt out of it, and still lets the prompt through", (t) => {
  const scratch = mkdtempSync(join(tmpdir(), "notched-built-hook-crash-"));
  const project = join(scratch, "project");
  const notchedHome = join(scratch, "notched-home");
  const stateDir = join(project, ".notched", "claude-code");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(notchedHome, { recursive: true });
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  // A file where the run records go: starting the run throws, which the hook reports and carries on from.
  writeFileSync(join(stateDir, "runs"), "not a folder");

  const env = { ...process.env, NOTCHED_HOME: notchedHome, OPENROUTER_API_KEY: "", JEV_API_KEY: "" };
  const prompt = "rename the payroll export helper and update its three callers please";
  const result = spawnSync(process.execPath, [hook], { cwd: project, input: JSON.stringify({ session_id: "bundle-crash", hook_event_name: "UserPromptSubmit", cwd: project, prompt }), encoding: "utf8", env, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[Notched\] Warning: Notched could not update run state/);

  const text = readFileSync(join(stateDir, "crashes", "hook.jsonl"), "utf8");
  assert.equal(text.includes("payroll"), false);
  const record = JSON.parse(text.trim()) as Record<string, unknown>;
  const build = JSON.parse(readFileSync(join(root, "apps", "claude-code-hook", "dist", "hook-build.json"), "utf8")) as { sourceHash: string };
  assert.equal(record.schema, "notched.claude-code.crash/1");
  assert.equal(record.stage, "run-state");
  assert.equal(record.event, "UserPromptSubmit");
  assert.equal(record.sessionId, "bundle-crash");
  assert.equal(record.hookBuild, build.sourceHash);
});
