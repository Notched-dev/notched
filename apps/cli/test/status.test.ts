import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { statusLines } from "../src/status.js";

// An empty Claude Code settings folder: no `notched install` hooks, whatever this machine has.
async function withEmptyClaudeSettings<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = await mkdtemp(join(tmpdir(), "notched-status-claude-"));
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
}

test("status in the home folder says Notched does not run there, and from the plugin that the plugin is installed", async () => {
  const lines = await withEmptyClaudeSettings(() => statusLines(homedir(), { plugin: true }));
  assert.ok(lines.some((line) => line.startsWith("Not a project folder")), lines.join("\n"));
  assert.ok(lines.some((line) => line.startsWith("Claude Code: the Notched plugin is installed")), lines.join("\n"));
  assert.ok(!lines.some((line) => line.includes("install the plugin")), lines.join("\n"));
});

test("status from the plugin in a project before its hooks ran says they start with the next session", async () => {
  const project = await mkdtemp(join(tmpdir(), "notched-status-project-"));
  const lines = await withEmptyClaudeSettings(() => statusLines(project, { plugin: true }));
  assert.ok(!lines.some((line) => line.startsWith("Not a project folder")), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("(they start with the next session)")), lines.join("\n"));
});

test("status outside the plugin, with nothing connected, still says how to connect", async () => {
  const project = await mkdtemp(join(tmpdir(), "notched-status-project-"));
  const lines = await withEmptyClaudeSettings(() => statusLines(project));
  assert.ok(lines.some((line) => line.startsWith("Claude Code: not connected yet")), lines.join("\n"));
});

test("status says where models run, and how to connect Notched Hosted when it is not connected", async () => {
  const project = await mkdtemp(join(tmpdir(), "notched-status-project-"));
  await writeFile(join(project, "notched.council.json"), JSON.stringify({ schemaVersion: "notched.council/1", tier: "cheap", budgets: { maxTotalTokens: 16000, maxCostUsd: 0.05, maxTimeMs: 45000, maxOutputTokensPerCall: 1200 }, members: ["judge", "pragmatist", "visionary"].map((id) => ({ id, provider: "hosted", model: "balanced" })) }));
  await writeFile(join(project, "notched.supervisor.json"), JSON.stringify({ schemaVersion: "notched.supervisor/1", provider: "hosted", model: "balanced", budgets: { maxTotalTokens: 12000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 2000 } }));
  const lines = await withEmptyClaudeSettings(() => statusLines(project));
  assert.ok(lines.includes("Models run on: Notched Hosted (this project's own settings files)"), lines.join("\n"));
  const account = lines.find((line) => line.startsWith("Notched Hosted account"));
  assert.match(account ?? "", /not connected, so Council and Supervisor cannot run; connect it: sign in in Notched Desktop \(Account\); or make a token on notched\.dev \(Account\) and add NOTCHED_HOSTED_TOKEN=\.\.\. to /, lines.join("\n"));
  assert.ok(!lines.some((line) => line.startsWith("Notched Hosted key")), "a Notched account is not called a key");
  const plugin = await withEmptyClaudeSettings(() => statusLines(project, { plugin: true }));
  assert.ok(plugin.some((line) => line.includes("connect it: make a token on notched.dev (Account) and add it with /plugin, notched, Configure options")), plugin.join("\n"));
});
