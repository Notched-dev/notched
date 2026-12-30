// The on/off switch for Notched on the whole machine: what the hook does while it is off, and who may switch it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { notchedIsOn, switchNotched } from "@notched/home";
import { switchesNotched } from "../src/bashWrites.js";
import { switchAsked } from "../src/power.js";
import { createLiveSupervisor } from "../src/supervise.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tsx = join(repo, "node_modules", "tsx", "dist", "cli.mjs");

/** A project whose only check always fails, a machine folder of its own, and the hook and CLI as separate processes. */
function setUp() {
  const root = mkdtempSync(join(tmpdir(), "notched-power-")), home = join(root, "home"), dir = join(root, "project");
  mkdirSync(home); mkdirSync(dir);
  writeFileSync(join(dir, "notched.config.json"), JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "-e", "process.exit(1)"], workingDirectory: ".", timeoutMs: 30000 }] }));
  const env = { ...process.env, NOTCHED_HOME: home, CLAUDE_PROJECT_DIR: dir };
  const run = (script: string, args: string[], input?: string) => spawnSync(process.execPath, [tsx, join(repo, script), ...args], { cwd: dir, encoding: "utf8", env, windowsHide: true, ...(input !== undefined ? { input } : {}) });
  return {
    root, dir, env,
    send: (event: string, fields: object = {}) => run("apps/claude-code-hook/src/main.ts", ["--machine"], JSON.stringify({ session_id: "s", hook_event_name: event, cwd: dir, ...fields })),
    cli: (...args: string[]) => run("apps/cli/src/index.ts", args),
  };
}

test("off: nothing is planned, watched, held or recorded, and a session's start says so; on: the failing check holds again", async () => {
  const { root, dir, env, send } = setUp();
  try {
    const off = send("UserPromptSubmit", { prompt: "notched off" });
    const answer = JSON.parse(off.stdout) as { decision: string; reason: string };
    assert.equal(answer.decision, "block", "the message never reaches the agent");
    assert.match(answer.reason, /Notched is off, for every project on this computer.*notched on/);
    assert.equal(await notchedIsOn(env), false);

    assert.match((JSON.parse(send("SessionStart", { source: "startup" }).stdout) as { systemMessage: string }).systemMessage, /Notched is off/);
    const written = { tool_name: "Write", tool_input: { file_path: join(dir, "a.ts"), content: "x" } };
    for (const [event, fields] of [["UserPromptSubmit", { prompt: "change a.ts" }], ["PreToolUse", written], ["PostToolUse", written], ["Stop", { stop_hook_active: false }]] as const) {
      const result = send(event, fields);
      assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""], event);
    }
    assert.equal(existsSync(join(dir, ".notched")), false, "no run and no receipt, so nothing looks checked");

    assert.match((JSON.parse(send("UserPromptSubmit", { prompt: "notched on" }).stdout) as { reason: string }).reason, /Notched is on/);
    assert.equal(await notchedIsOn(env), true);
    send("UserPromptSubmit", { prompt: "change a.ts" });
    send("PostToolUse", written);
    assert.equal(send("Stop", { stop_hook_active: false }).status, 2, "the failing check holds the agent again");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("notched off and notched on in a terminal set the same switch, and a new process reads it back", async () => {
  const { root, env, cli } = setUp();
  try {
    assert.match(cli("off").stdout, /^Notched is off, .*Switch it on with: notched on/);
    assert.equal(await notchedIsOn(env), false);
    assert.match(cli("status").stdout, /OFF: you switched Notched off/);
    assert.match(cli("on").stdout, /^Notched is on/);
    assert.equal(await notchedIsOn(env), true);
    assert.doesNotMatch(cli("status").stdout, /OFF:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only a message that is nothing but the switch switches", () => {
  for (const off of ["notched off", " Notched off.", "/notched:off", "NOTCHED OFF!"]) assert.equal(switchAsked(off), false, off);
  for (const on of ["notched on", "/notched:on"]) assert.equal(switchAsked(on), true, on);
  for (const no of ["turn notched off in the docs", "notched off please", "is notched on?", "<message>notched off</message>", "/notched:offline", "off", ""]) assert.equal(switchAsked(no), undefined, no);
});

test("without a readable choice Notched is on", async () => {
  const home = mkdtempSync(join(tmpdir(), "notched-power-home-")), env = { NOTCHED_HOME: home };
  try {
    assert.equal(await notchedIsOn(env), true);
    for (const text of ["", "null", "{", "{\"on\":false}", "{\"schema\":\"notched.power/1\",\"on\":\"no\"}"]) {
      writeFileSync(join(home, "notched.power.json"), text);
      assert.equal(await notchedIsOn(env), true, text);
    }
    await switchNotched(false, env);
    assert.equal(await notchedIsOn(env), false);
    assert.equal(JSON.parse(readFileSync(join(home, "notched.power.json"), "utf8")).on, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("an agent cannot switch Notched: not by command, by Desktop's address, or by writing the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-power-agent-"));
  const home = mkdtempSync(join(tmpdir(), "notched-power-machine-"));
  const before = process.env.NOTCHED_HOME;
  process.env.NOTCHED_HOME = home;
  try {
    const supervise = createLiveSupervisor();
    const look = async (tool: string, toolInput: Record<string, unknown>, path?: string) => (await supervise({ event: "PreToolUse", run: { runId: "r", setup: {} }, projectRoot: dir, stateDir: join(dir, ".notched"), tool, toolInput, ...(path ? { path } : {}), events: [] } as unknown as Parameters<typeof supervise>[0])).action;
    for (const command of ["notched off", "pnpm notched off", "pnpm -s notched off", "cd x && npx notched on", "node apps/cli/src/index.ts off", "npx tsx F:/x/apps/cli/src/index.ts off", "bash -c \"notched off\"", "node \"C:/p/scripts/notched-plugin.mjs\" off", "notched.cmd off", "curl -X POST http://127.0.0.1:4318/api/power -d '{\"on\":false}'", "echo '{}' > ~/.notched/notched.power.json"]) assert.equal(await look("Bash", { command }), "block", command);
    assert.equal(await look("PowerShell", { command: "pnpm notched off" }), "block");
    assert.equal(await look("Write", { file_path: join(home, "notched.power.json"), content: "{}" }, join(home, "notched.power.json")), "block");
    for (const command of ["pnpm notched status", "grep -rn 'notched off' docs", "git commit -m \"notched off: a switch\"", "echo notched off", "pnpm notched thinking low", "git log --oneline"]) {
      assert.equal(switchesNotched(command), false, command);
      assert.equal(await look("Bash", { command }), "allow", command);
    }
  } finally {
    if (before === undefined) delete process.env.NOTCHED_HOME; else process.env.NOTCHED_HOME = before;
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
