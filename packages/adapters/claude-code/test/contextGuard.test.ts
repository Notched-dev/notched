// The context guard (contextGuard.ts): a fork in a large context is stopped once, and a prompt after an idle hour in a
// large context is told about /clear (normal) or stopped once (strict).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, lastCall, readContextGuard, runHook, writeContextGuard, contextGuardPath, type HookOptions } from "@notched/adapter-claude-code";

const call = (tokens: number, timestamp: string): string =>
  JSON.stringify({ type: "assistant", timestamp, message: { id: `m-${timestamp}`, role: "assistant", content: [{ type: "text", text: "secret words" }], usage: { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: tokens - 1, output_tokens: 5 } } });
const fork = (dir: string, transcript: string, prompt = "review the fix") =>
  JSON.stringify({ session_id: "guard", hook_event_name: "PreToolUse", cwd: dir, transcript_path: transcript, tool_name: "Agent", tool_input: { subagent_type: "fork", description: "Review", prompt } });
const submit = (dir: string, transcript: string, prompt: string) =>
  JSON.stringify({ session_id: "guard", hook_event_name: "UserPromptSubmit", cwd: dir, transcript_path: transcript, prompt });

async function withDir(fn: (dir: string, transcript: string, options: HookOptions) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-guard-"));
  try {
    const options: HookOptions = { projectRoot: dir, trackWorkingTree: false, joinMidTurnMessages: false, now: () => new Date("2026-12-06T12:00:00Z") };
    await fn(dir, join(dir, "t.jsonl"), options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("lastCall reads the last main-thread call's size and time", () =>
  withDir(async (_dir, transcript) => {
    writeFileSync(transcript, [call(10_000, "2026-12-06T09:00:00Z"), call(200_000, "2026-12-06T10:00:00Z")].join("\n"));
    const last = await lastCall(transcript);
    assert.equal(last?.tokens, 200_000);
    assert.equal(last?.at?.toISOString(), "2026-12-06T10:00:00.000Z");
  }));

test("a fork in a large context is stopped once with the reason, and the same call sent again goes through", () =>
  withDir(async (dir, transcript, options) => {
    writeFileSync(transcript, call(700_000, "2026-12-06T11:59:00Z"));
    const first = await runHook(fork(dir, transcript), options);
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr!, /fork copies this whole conversation \(about 700k tokens\)/);
    assert.match(first.stderr!, /send the same fork call again/);
    assert.doesNotMatch(first.stderr!, /secret words/);
    assert.equal(first.record!.contextGuard, "fork-stopped");
    assert.equal(first.record!.decision, "denied");
    const again = await runHook(fork(dir, transcript), options);
    assert.equal(again.exitCode, HOOK_EXIT.proceed, "the agent chose the fork");
    assert.equal(again.record!.contextTokens, 700_000);
    assert.equal((await runHook(fork(dir, transcript, "another task"), options)).exitCode, HOOK_EXIT.block, "a different fork is asked about again");
  }));

test("no fork stop in a small context, for a fresh subagent, or with the guard off", () =>
  withDir(async (dir, transcript, options) => {
    writeFileSync(transcript, call(90_000, "2026-12-06T11:59:00Z"));
    assert.equal((await runHook(fork(dir, transcript), options)).exitCode, HOOK_EXIT.proceed);
    writeFileSync(transcript, call(700_000, "2026-12-06T11:59:00Z"));
    const fresh = JSON.stringify({ session_id: "guard", hook_event_name: "PreToolUse", cwd: dir, transcript_path: transcript, tool_name: "Agent", tool_input: { subagent_type: "general-purpose", prompt: "x" } });
    assert.equal((await runHook(fresh, options)).exitCode, HOOK_EXIT.proceed);
    assert.equal((await runHook(fork(dir, transcript), { ...options, contextGuard: "off" })).exitCode, HOOK_EXIT.proceed);
  }));

test("normal: a prompt after an idle hour in a large context tells the user, and the run starts as usual", () =>
  withDir(async (dir, transcript, options) => {
    writeFileSync(transcript, call(260_000, "2026-12-06T09:00:00Z"));
    const prompt = await runHook(submit(dir, transcript, "new task"), { ...options, contextGuard: "normal" });
    assert.equal(prompt.exitCode, HOOK_EXIT.proceed);
    const output = JSON.parse(prompt.stdout!) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    assert.match(output.systemMessage, /idle for 3 hours and holds about 260k tokens/);
    assert.match(output.systemMessage, /\/clear/);
    assert.equal(output.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(output.hookSpecificOutput.additionalContext, /This prompt is Notched run/, "the agent still gets the run's context");
    assert.doesNotMatch(output.hookSpecificOutput.additionalContext, /idle/, "the notice is for the user only");
    assert.equal(prompt.record!.contextGuard, "idle-notice");
    assert.equal(prompt.record!.idleMinutes, 180);
    assert.ok(prompt.record!.runId);

    writeFileSync(transcript, call(260_000, "2026-12-06T11:30:00Z"));
    const recent = await runHook(submit(dir, transcript, "follow-up"), { ...options, contextGuard: "normal" });
    assert.match(recent.stdout!, /^\[Notched\]/, "not idle: plain context, no notice");
    writeFileSync(transcript, call(120_000, "2026-12-06T09:00:00Z"));
    assert.match((await runHook(submit(dir, transcript, "small"), { ...options, contextGuard: "normal" })).stdout!, /^\[Notched\]/, "small context: no notice");
  }));

test("strict: an idle prompt in a large context is stopped once before any run starts; sent again it goes through", () =>
  withDir(async (dir, transcript, options) => {
    writeFileSync(transcript, call(260_000, "2026-12-06T09:00:00Z"));
    const strict: HookOptions = { ...options, contextGuard: "strict" };
    const stopped = await runHook(submit(dir, transcript, "new task"), strict);
    assert.equal(stopped.exitCode, HOOK_EXIT.block);
    assert.match(stopped.stderr!, /stopped this prompt/);
    assert.match(stopped.stderr!, /send the same prompt again/);
    assert.equal(stopped.record!.contextGuard, "idle-stopped");
    assert.equal(stopped.record!.runId, undefined, "no run for a stopped prompt");
    const again = await runHook(submit(dir, transcript, "new task"), strict);
    assert.equal(again.exitCode, HOOK_EXIT.proceed);
    assert.match(again.stdout!, /^\[Notched\]/, "continued on purpose: nothing more said");
    assert.ok(again.record!.runId);
    assert.equal((await runHook(submit(dir, transcript, "off"), { ...options, contextGuard: "off" })).stdout!.startsWith("[Notched]"), true);
  }));

test("the guard level is read from Notched's per-machine folder; missing or invalid is normal", async () => {
  const home = mkdtempSync(join(tmpdir(), "notched-home-"));
  try {
    const environment = { ...process.env, NOTCHED_HOME: home };
    assert.equal(await readContextGuard(environment), "normal");
    await writeContextGuard("strict", environment);
    assert.equal(await readContextGuard(environment), "strict");
    writeFileSync(contextGuardPath(environment), "{\"schema\":\"notched.context/1\",\"level\":\"loud\"}");
    assert.equal(await readContextGuard(environment), "normal");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
