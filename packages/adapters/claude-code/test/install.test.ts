import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { notchedHookCommands, notchedInstallStatus } from "@notched/adapter-claude-code";

const hooks = (command: string, failures = true) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command }] }], PostToolUse: [{ hooks: [{ type: "command", command: "my-formatter" }] }], ...(failures ? { PostToolUseFailure: [{ matcher: "*", hooks: [{ type: "command", command }] }] } : {}) } });

test("install status: none, current (machine flag), outdated (no flag), and a project's own hooks", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "notched-install-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const claude = join(root, "claude");
  const project = join(root, "project");
  mkdirSync(claude);
  mkdirSync(join(project, ".claude"), { recursive: true });
  const env = { CLAUDE_CONFIG_DIR: claude };
  assert.deepEqual(await notchedInstallStatus(project, env), { machine: "none", projectHasOwnHooks: false });
  writeFileSync(join(claude, "settings.json"), hooks('node x/apps/claude-code-hook/src/main.ts --machine --protect ".env"'));
  assert.equal((await notchedInstallStatus(project, env)).machine, "current");
  writeFileSync(join(claude, "settings.json"), hooks('node "x/apps/claude-code-hook/dist/hook.mjs" --machine --protect ".env"'));
  assert.equal((await notchedInstallStatus(project, env)).machine, "current", "the built machine command remains recognizable");
  writeFileSync(join(claude, "settings.json"), hooks('node "x/apps/claude-code-hook/dist/hook.mjs" --machine', false));
  assert.equal((await notchedInstallStatus(project, env)).machine, "outdated", "an install without the failed-call hook needs updating");
  writeFileSync(join(claude, "settings.json"), hooks("node x/apps/claude-code-hook/src/main.ts"));
  assert.equal((await notchedInstallStatus(project, env)).machine, "outdated");
  writeFileSync(join(project, ".claude", "settings.local.json"), hooks("node x/packages/adapters/claude-code/src/hookEntry.ts"));
  assert.equal((await notchedInstallStatus(project, env)).projectHasOwnHooks, true);
  assert.equal((await notchedInstallStatus(project, env)).projectHooksMissFailures, undefined, "project hooks with the failure hook are fine");
  writeFileSync(join(project, ".claude", "settings.local.json"), hooks("node x/packages/adapters/claude-code/src/hookEntry.ts", false));
  assert.equal((await notchedInstallStatus(project, env)).projectHooksMissFailures, true, "older project hooks miss failed calls");
  writeFileSync(join(project, ".claude", "settings.local.json"), "{not json");
  assert.equal((await notchedInstallStatus(project, env)).projectHasOwnHooks, false, "an unreadable file has no Notched hooks");
});

test("only Notched's commands are counted", () => {
  assert.deepEqual(notchedHookCommands(JSON.parse(hooks("node x/apps/claude-code-hook/src/main.ts", false))), ["node x/apps/claude-code-hook/src/main.ts"]);
  assert.deepEqual(notchedHookCommands({ hooks: "nope" }), []);
});
