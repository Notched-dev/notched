// A Notched hook call that failed or timed out let its tool call through unwatched: the run's receipt says so.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, missedHookCalls, missedHooksLimitation, runHook } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "../src/gate.js";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";

const NOTCHED = 'node "C:/Users/x/.notched/hook/notched-hook.mjs" --machine';
const PLUGIN = 'sh "${CLAUDE_PLUGIN_ROOT}/scripts/hook.sh" --plugin';
let id = 0;
/** A line as Claude Code 2.1 writes it. */
const line = (at: string, type: string, hookEvent: string, command: string, extra: object = {}) =>
  `${JSON.stringify({ type: "attachment", timestamp: at, attachment: { type, hookEvent, hookName: hookEvent, toolUseID: `toolu_${++id}`, command, ...extra } })}\n`;
const BEFORE = "2026-12-23T09:00:00.000Z", START = "2026-12-23T10:00:00.000Z", DURING = "2026-12-23T10:05:00.000Z";

test("only Notched's own failed or timed-out hook calls since the run began are counted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-missed-"));
  try {
    const file = join(dir, "t.jsonl");
    const failed = line(DURING, "hook_non_blocking_error", "PreToolUse", NOTCHED, { exitCode: 1 });
    writeFileSync(file, [
      line(BEFORE, "hook_non_blocking_error", "PreToolUse", NOTCHED, { exitCode: 1 }),
      failed, failed, // the same call twice counts once
      line(DURING, "hook_cancelled", "PreToolUse", PLUGIN, { timedOut: true }),
      line(DURING, "hook_cancelled", "PreToolUse", NOTCHED), // the user interrupted it
      line(DURING, "hook_non_blocking_error", "PostToolUse", PLUGIN, { exitCode: 127 }),
      line(DURING, "hook_non_blocking_error", "PostToolUse", "sh ./my-own-hook.sh", { exitCode: 1 }),
      line(DURING, "hook_success", "PostToolUse", NOTCHED, { exitCode: 0 }),
      `${JSON.stringify({ type: "user", timestamp: DURING, message: { content: 'text about "hook_non_blocking_error"' } })}\n`,
      '{"broken "hook_cancelled"\n',
    ].join(""));
    const missed = await missedHookCalls(file, START);
    assert.deepEqual(missed, { beforeTool: 2, afterTool: 1, other: 0, atLeast: false });
    assert.equal(missedHooksLimitation(missed), "Notched's own hook failed or ran out of time 3 times during this run (2 before a tool call, 1 after a tool call), so Notched did not watch those moments.");
    assert.equal((await missedHookCalls(file, START, 400))?.atLeast, true, "the run began before the part that was read");
    assert.equal(missedHooksLimitation(await missedHookCalls(file, "2026-12-23T11:00:00.000Z")), undefined);
    assert.equal(missedHooksLimitation(await missedHookCalls(join(dir, "missing.jsonl"), START)), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const failures of [1, 0]) {
  test(`the receipt of a checked run ${failures ? "says Notched missed a moment" : "has no such line when nothing failed"}; the verdict stays the same`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "notched-missed-"));
    try {
      writeFileSync(join(dir, "notched.config.json"), JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "-e", "process.exit(0)"], workingDirectory: ".", timeoutMs: 30000 }] }));
      const transcript = join(dir, "t.jsonl");
      const send = (event: string, fields: object = {}) => runHook(JSON.stringify({ session_id: "s", hook_event_name: event, cwd: dir, transcript_path: transcript, ...fields }), { projectRoot: dir, stopGate: createCoreStopGate() });
      const runId = (await send("UserPromptSubmit", { prompt: "change a.ts" })).record!.runId!;
      writeFileSync(transcript, failures ? line(new Date(Date.now() + 1000).toISOString(), "hook_non_blocking_error", "PreToolUse", NOTCHED, { exitCode: 1 }) : "{}\n");
      await send("PostToolUse", { tool_name: "Write", tool_input: { file_path: join(dir, "a.ts") } });
      assert.equal((await send("Stop", { stop_hook_active: false })).exitCode, HOOK_EXIT.proceed);
      const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
      assert.equal(run?.gate?.lastVerdict, "PASS");
      const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
      assertStoredReceipt(envelope);
      assert.equal(limitationTexts(envelope).filter((text: string) => /1 time during this run \(1 before a tool call\)/.test(text)).length, failures);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
