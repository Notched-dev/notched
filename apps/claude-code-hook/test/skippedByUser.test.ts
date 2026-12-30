// "skip notched: ..." and /notched:skip: the user leaves Notched out of one message.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, leavesNotchedOut, runHook, type HookOptions } from "@notched/adapter-claude-code";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import { createCoreStopGate } from "../src/gate.js";
import { writeEndingReceipt } from "../src/endingReceipt.js";

/** A project whose only check always fails, and a hook that counts what Notched does. */
function setUp(): { dir: string; seen: { planned: number; watched: number }; send: (event: string, fields?: object) => ReturnType<typeof runHook>; store: RunStore } {
  const dir = mkdtempSync(join(tmpdir(), "notched-skip-")), seen = { planned: 0, watched: 0 };
  writeFileSync(join(dir, "notched.config.json"), JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "-e", "process.exit(1)"], workingDirectory: ".", timeoutMs: 30000 }] }));
  const options: HookOptions = {
    projectRoot: dir,
    protectedPaths: [".env"],
    stopGate: createCoreStopGate(),
    setupRun: async () => ({ plan: true, supervise: true, gate: true, requirements: "required" }),
    planRun: async () => { seen.planned += 1; return { requirements: [] }; },
    supervise: async () => { seen.watched += 1; return { action: "allow" }; },
    onRunEnding: async (run, reason, context) => (reason === "stopped" && run.setup?.gate === false ? writeEndingReceipt({ ...context, run, reason: "no-gate-step" }) : undefined),
  };
  return { dir, seen, store: new RunStore(join(dir, ".notched", "claude-code")), send: (event, fields = {}) => runHook(JSON.stringify({ session_id: "s", hook_event_name: event, cwd: dir, ...fields }), options) };
}
const write = (dir: string, file: string) => ({ tool_name: "Write", tool_input: { file_path: join(dir, file) } });

for (const prompt of ["skip notched: are you almost done?", "/notched:skip are you almost done?"]) {
  test(`"${prompt}" is not planned, watched or checked, and is recorded as skipped, not passed; the next message is checked`, async () => {
    const { dir, seen, send, store } = setUp();
    try {
      const started = await send("UserPromptSubmit", { prompt });
      assert.match(started.stdout ?? "", /left Notched out of this message/);
      assert.equal((await send("PreToolUse", write(dir, ".env"))).exitCode, HOOK_EXIT.block, "secrets stay blocked");
      await send("PostToolUse", write(dir, "a.ts"));
      assert.equal((await send("Stop", { stop_hook_active: false })).exitCode, HOOK_EXIT.proceed);
      assert.deepEqual(seen, { planned: 0, watched: 0 });
      const run = await store.loadRun(started.record!.runId!);
      assert.equal(run?.gate?.lastVerdict, "SKIPPED");
      assert.match(run!.gate!.reasons!.join(" "), /user left Notched out/);
      const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
      assertStoredReceipt(envelope);
      assert.equal(envelope.receipt.outcome.kind, "not-checked");
      assert.equal(envelope.receipt.gate.verdict, "UNKNOWN");
      assert.ok(limitationTexts(envelope).some((line: string) => line.startsWith("The user left Notched out")));

      await send("UserPromptSubmit", { prompt: "now change a.ts" });
      await send("PostToolUse", write(dir, "a.ts"));
      assert.equal((await send("Stop", { stop_hook_active: false })).exitCode, HOOK_EXIT.block, "the failing check holds the next message");
      assert.deepEqual(seen, { planned: 1, watched: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("only the start of the user's own message leaves Notched out", () => {
  for (const yes of ["skip notched: hi", "Skip Notched, are you done?", " skip notched\nare you done?", "skip notched", "/notched:skip", "/notched:skip hi"]) assert.equal(leavesNotchedOut(yes), true, yes);
  for (const no of ["skip notched tests in the README", "please skip notched: hi", "fix it, then /notched:skip", "/notched:skipper", "/notched:light", "<task-notification>skip notched: x</task-notification>", ""]) assert.equal(leavesNotchedOut(no), false, no);
});
