import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_CODE_CAPABILITIES,
  HOOK_EXIT,
  buildHookSettings,
  decideHook,
  describeClaudeCodeAdapter,
  detectNotchedHooks,
  matchProtectedPath,
  parseHookInput,
  runHook,
} from "@notched/adapter-claude-code";

const ROOT = process.platform === "win32" ? "C:\\proj" : "/proj";
const PROTECT = [".env", ".env.*", "secrets/**"];
const pre = (tool: string, toolInput: Record<string, unknown>) =>
  JSON.stringify({ session_id: "s-1", hook_event_name: "PreToolUse", cwd: ROOT, tool_name: tool, tool_input: toolInput });
const parse = (raw: string) => {
  const result = parseHookInput(raw);
  assert.ok(result.ok, result.ok ? "" : result.error);
  return result.input;
};

test("protected patterns match file names anywhere and directory globs", () => {
  assert.equal(matchProtectedPath(join(ROOT, ".env.local"), ROOT, PROTECT)?.pattern, ".env.*");
  assert.equal(matchProtectedPath(join(ROOT, "apps", "x", ".env"), ROOT, PROTECT)?.pattern, ".env");
  assert.equal(matchProtectedPath(join(ROOT, "secrets", "a", "key.pem"), ROOT, PROTECT)?.pattern, "secrets/**");
  assert.equal(matchProtectedPath("secrets/key.pem", ROOT, PROTECT)?.pattern, "secrets/**");
  assert.equal(matchProtectedPath(join(ROOT, ".env.example.md", ".."), ROOT, PROTECT), undefined);
  assert.equal(matchProtectedPath(join(ROOT, "src", "env.ts"), ROOT, PROTECT), undefined);
  assert.equal(matchProtectedPath(join(ROOT, "README.md"), ROOT, PROTECT), undefined);
});

test("a .env wildcard leaves env templates alone; naming a template or a broader pattern still protects it", () => {
  for (const name of [".env.example", ".env.sample", ".env.template", ".ENV.EXAMPLE"]) {
    if (name === ".ENV.EXAMPLE" && process.platform !== "win32") continue;
    assert.equal(matchProtectedPath(join(ROOT, name), ROOT, PROTECT), undefined, name);
    assert.equal(matchProtectedPath(join(ROOT, "apps", "web", name), ROOT, [".env*", "**/.env.*"]), undefined, name);
  }
  assert.equal(matchProtectedPath(join(ROOT, ".env.local"), ROOT, PROTECT)?.pattern, ".env.*", "real env files stay protected");
  assert.equal(matchProtectedPath(join(ROOT, ".env.example.local"), ROOT, PROTECT)?.pattern, ".env.*");
  assert.equal(matchProtectedPath(join(ROOT, ".env.example"), ROOT, [...PROTECT, ".env.example"])?.pattern, ".env.example");
  assert.equal(matchProtectedPath(join(ROOT, "secrets", ".env.example"), ROOT, PROTECT)?.pattern, "secrets/**");
  // A pattern that spells out the template's name with a wildcard names it on purpose (found in review).
  assert.equal(matchProtectedPath(join(ROOT, ".env.example"), ROOT, [".env.example*"])?.pattern, ".env.example*");
  assert.equal(matchProtectedPath(join(ROOT, ".env.example"), ROOT, [".env.exampl?"])?.pattern, ".env.exampl?");
  for (const broad of [".env*", ".env.*", ".env?*", "**/.env.*"]) assert.equal(matchProtectedPath(join(ROOT, ".env.example"), ROOT, [broad]), undefined, broad);
  const decision = decideHook(parse(pre("Write", { file_path: join(ROOT, ".env.example"), content: "OPENROUTER_API_KEY=" })), { projectRoot: ROOT, protectedPaths: PROTECT });
  assert.notEqual(decision.exitCode, HOOK_EXIT.block);
});

test("PreToolUse on a protected path is blocked with a reason for Claude", () => {
  for (const [tool, field] of [["Read", "file_path"], ["Write", "file_path"], ["Edit", "file_path"], ["NotebookEdit", "notebook_path"]] as const) {
    const decision = decideHook(parse(pre(tool, { [field]: join(ROOT, ".env.local") })), { projectRoot: ROOT, protectedPaths: PROTECT });
    assert.equal(decision.exitCode, HOOK_EXIT.block, tool);
    assert.match(decision.stderr!, /protected path '\.env\.local'/);
    assert.equal(decision.record?.decision, "denied");
  }
});

test("unprotected file tools and PostToolUse proceed", () => {
  const ok = decideHook(parse(pre("Read", { file_path: join(ROOT, "README.md") })), { projectRoot: ROOT, protectedPaths: PROTECT });
  assert.equal(ok.exitCode, HOOK_EXIT.proceed);
  assert.equal(ok.record?.path, "README.md");
  const post = parse(JSON.stringify({ session_id: "s-1", hook_event_name: "PostToolUse", cwd: ROOT, tool_name: "Read", tool_input: { file_path: join(ROOT, ".env") } }));
  assert.equal(decideHook(post, { projectRoot: ROOT, protectedPaths: PROTECT }).exitCode, HOOK_EXIT.proceed);
});

test("a file tool with an unreadable target fails closed when protection is configured", () => {
  const decision = decideHook(parse(pre("Write", { content: "x" })), { projectRoot: ROOT, protectedPaths: PROTECT });
  assert.equal(decision.exitCode, HOOK_EXIT.block);
  assert.equal(decideHook(parse(pre("Write", { content: "x" })), { projectRoot: ROOT }).exitCode, HOOK_EXIT.proceed);
});

test("Bash commands are recorded truncated, or not at all when disabled", () => {
  const long = `echo ${"x".repeat(600)}`;
  const decision = decideHook(parse(pre("Bash", { command: long })), { projectRoot: ROOT });
  assert.equal(decision.record?.command?.length, 500);
  assert.equal(decision.record?.commandTruncated, true);
  assert.match(decision.record!.inputSha256!, /^sha256:[0-9a-f]{64}$/);
  assert.equal(decideHook(parse(pre("Bash", { command: "ls" })), { projectRoot: ROOT, recordCommands: false }).record?.command, undefined);
});

test("hook input parsing ignores unknown fields and rejects missing essentials", () => {
  assert.equal(parseHookInput(JSON.stringify({ session_id: "s", hook_event_name: "Stop", cwd: ROOT, stop_hook_active: true, future_field: 1 })).ok, true);
  assert.equal(parseHookInput(`﻿${JSON.stringify({ session_id: "s", hook_event_name: "Stop", cwd: ROOT })}`).ok, true, "leading BOM");
  for (const raw of ["nope", "[]", JSON.stringify({ hook_event_name: "Stop", cwd: ROOT }), JSON.stringify({ session_id: "s", hook_event_name: "Unknown", cwd: ROOT }), JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: ROOT })]) {
    assert.equal(parseHookInput(raw).ok, false, raw);
  }
});

test("runHook appends one JSONL record per event and fails closed on unreadable protected PreToolUse", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-cc-"));
  try {
    const input = JSON.stringify({ session_id: "s/../1", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Read", tool_input: { file_path: join(dir, ".env.local") } });
    const denied = await runHook(input, { projectRoot: dir, protectedPaths: PROTECT });
    assert.equal(denied.exitCode, HOOK_EXIT.block);
    await runHook(JSON.stringify({ session_id: "s/../1", hook_event_name: "Stop", cwd: dir, stop_hook_active: false }), { projectRoot: dir });
    const lines = readFileSync(join(dir, ".notched", "claude-code", "s____1.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => [line.event, line.decision]), [["PreToolUse", "denied"], ["Stop", "observed"]]);
    assert.equal(JSON.stringify(lines).includes("tool_input"), false);

    const broken = JSON.stringify({ session_id: "s", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Read" });
    assert.equal((await runHook(broken, { projectRoot: dir, protectedPaths: PROTECT })).exitCode, HOOK_EXIT.block);
    assert.equal((await runHook(broken, { projectRoot: dir })).exitCode, HOOK_EXIT.nonBlockingError);
    assert.equal((await runHook("not json", { projectRoot: dir, protectedPaths: PROTECT })).exitCode, HOOK_EXIT.nonBlockingError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detection claims capabilities only for configured Notched hooks", () => {
  const settings = buildHookSettings({ command: "tsx hookEntry.ts", protectedPaths: PROTECT });
  const full = detectNotchedHooks([settings]);
  assert.deepEqual(full.capabilities.sort(), [CLAUDE_CODE_CAPABILITIES.blockProtectedFileTools, CLAUDE_CODE_CAPABILITIES.observeEvents].sort());
  assert.ok(full.notes.some((note) => /Bash/.test(note)));

  assert.deepEqual(detectNotchedHooks([]).capabilities, []);
  assert.deepEqual(detectNotchedHooks([settings, { disableAllHooks: true }]).capabilities, []);
  assert.deepEqual(detectNotchedHooks([settings], ["someone-else"]).capabilities, []);

  const partial = structuredClone(settings) as any;
  partial.hooks.PreToolUse[0].matcher = "Read|Write";
  assert.deepEqual(detectNotchedHooks([partial]).capabilities, [CLAUDE_CODE_CAPABILITIES.observeEvents]);

  const { descriptor } = describeClaudeCodeAdapter({ version: "0.1.0", runtimeVersion: "test", settingsSources: [settings], observedCapabilities: ["workspace.read"] });
  assert.equal(descriptor.id, "claude-code");
  assert.equal(descriptor.executionMode, "local");
  assert.ok(descriptor.capabilities.includes("workspace.read"));
});

test("the hook entry script blocks a protected Read end to end", () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-cc-entry-"));
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const entry = join(here, "..", "src", "hookEntry.ts");
    const tsx = join(here, "..", "..", "..", "..", "node_modules", "tsx", "dist", "cli.mjs");
    const run = (input: object, args: string[]) =>
      spawnSync(process.execPath, [tsx, entry, ...args], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
    const blocked = run({ session_id: "e2e", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Read", tool_input: { file_path: join(dir, ".env.local") } }, ["--protect", ".env.*"]);
    assert.equal(blocked.status, HOOK_EXIT.block, blocked.stderr);
    assert.match(blocked.stderr, /Notched blocked Read/);
    const allowed = run({ session_id: "e2e", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Read", tool_input: { file_path: join(dir, "a.txt") } }, ["--protect", ".env.*"]);
    assert.equal(allowed.status, HOOK_EXIT.proceed, allowed.stderr);
    const misconfigured = run({ session_id: "e2e", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Read", tool_input: { file_path: "a" } }, ["--protect"]);
    assert.equal(misconfigured.status, HOOK_EXIT.block);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hook settings can give prompts their own command, and Council planning is reported as a note", () => {
  const settings = buildHookSettings({ command: "tsx hookEntry.ts", promptCommand: "tsx claude-code-hook/src/main.ts --council", promptTimeoutSeconds: 60 });
  const prompt = (settings.hooks.UserPromptSubmit![0] as { hooks: Array<{ command: string; timeout: number }> }).hooks[0]!;
  assert.deepEqual([prompt.command, prompt.timeout], ["tsx claude-code-hook/src/main.ts --council", 60]);
  assert.ok(detectNotchedHooks([settings]).notes.some((note) => /Council planning is configured/.test(note)));
  assert.ok(!detectNotchedHooks([buildHookSettings({ command: "tsx hookEntry.ts" })]).notes.some((note) => /Council/.test(note)));
});

test("on Windows, a name Windows opens as a protected file is protected: trailing dots and spaces, alternate streams", { skip: process.platform !== "win32" }, () => {
  for (const name of [".env ", ".env.", ".env . .", ".env::$DATA", ".env:hidden", ".env.local ", ".ENV.LOCAL::$DATA"]) {
    assert.ok(matchProtectedPath(join(ROOT, name), ROOT, PROTECT), `'${name}' opens a protected file`);
  }
  assert.equal(matchProtectedPath(join(ROOT, "secrets.", "key.pem"), ROOT, PROTECT)?.pattern, "secrets/**", "a folder name too");
  assert.equal(matchProtectedPath(join(ROOT, ".env.example "), ROOT, PROTECT), undefined, "still the template");
  assert.equal(matchProtectedPath(join(ROOT, "src", "env.ts"), ROOT, PROTECT), undefined);
  assert.equal(matchProtectedPath(String.raw`C:\elsewhere\.env `, ROOT, PROTECT)?.pattern, ".env", "outside the project, the drive is kept");
});
