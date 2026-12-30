import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runHook, type HookOptions } from "@notched/adapter-claude-code";
import { loadLiveRuns } from "../src/liveRuns.js";

test("a nudge held until after the action reaches Desktop as a held record and a delivered one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-live-held-"));
  mkdirSync(join(dir, ".git"));
  try {
    const options: HookOptions = {
      projectRoot: dir,
      trackWorkingTree: false,
      supervise: async (context) => (context.event === "PreToolUse" ? { action: "nudge", rule: "skip-verification", message: "Skipped hooks." } : { action: "allow" }),
    };
    const send = (body: object) => runHook(JSON.stringify({ session_id: "s", cwd: dir, ...body }), options);
    await send({ hook_event_name: "UserPromptSubmit", prompt: "commit it" });
    const call = { tool_name: "Bash", tool_input: { command: "git commit --no-verify -m x" } };
    await send({ hook_event_name: "PreToolUse", ...call });
    await send({ hook_event_name: "PostToolUse", ...call });
    const snapshot = await loadLiveRuns(dir);
    const events = snapshot.sessions.flatMap((session) => session.runs.flatMap((run) => run.events));
    const flagged = events.filter((event) => event.supervisor);
    assert.deepEqual(flagged.map((event) => [event.event, event.supervisor]), [
      ["PreToolUse", { action: "nudge", rule: "skip-verification", held: true }],
      ["PostToolUse", { action: "nudge", rule: "skip-verification" }],
    ]);
    assert.equal(flagged[0]!.inputSha256, flagged[1]!.inputSha256, "the view pairs them by tool and input hash");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Desktop counts stopped actions, not the gate holding the agent, as denied", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-live-stop-"));
  mkdirSync(join(dir, ".git"));
  try {
    const options: HookOptions = {
      projectRoot: dir,
      trackWorkingTree: false,
      protectedPaths: [".env"],
      stopGate: async () => ({ verdict: "FAIL", reasons: ["not yet"] }),
    };
    const send = (body: object) => runHook(JSON.stringify({ session_id: "s", cwd: dir, ...body }), options);
    await send({ hook_event_name: "UserPromptSubmit", prompt: "do it" });
    await send({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(dir, ".env"), content: "x" } });
    await send({ hook_event_name: "Stop", stop_hook_active: false });
    const snapshot = await loadLiveRuns(dir);
    const run = snapshot.sessions[0]!.runs[0]!;
    assert.deepEqual(run.events.filter((event) => event.decision === "denied").map((event) => event.event), ["PreToolUse", "Stop"]);
    assert.equal(run.counts.denials, 1);
    assert.equal(snapshot.totals.deniedEvents, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
