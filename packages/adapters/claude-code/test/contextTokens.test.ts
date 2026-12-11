// Keeping the agent's context small: setup notes are not repeated within a session, a
// compaction puts the active run's to-dos back, and a finished task in a large session gets a /clear hint for the user.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, contextTokens, readReplyStyle, replyStylePath, runHook, writeReplyStyle, type HookOptions } from "@notched/adapter-claude-code";

const SETUP_NOTE = "This run follows Test Profile · Standard (test/standard, version 1.0, chosen in the project's notched.profile.json): Council plans to-dos as guidance.";
const submit = (dir: string, text: string, transcript?: string) => JSON.stringify({ session_id: "ctx", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: text, ...(transcript ? { transcript_path: transcript } : {}) });
const start = (dir: string, source: string) => JSON.stringify({ session_id: "ctx", hook_event_name: "SessionStart", cwd: dir, source });
const stop = (dir: string, transcript?: string) => JSON.stringify({ session_id: "ctx", hook_event_name: "Stop", cwd: dir, stop_hook_active: false, ...(transcript ? { transcript_path: transcript } : {}) });

function assistant(id: string, usage: Record<string, number>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text: "secret words" }], usage }, ...extra });
}

async function withDir(fn: (dir: string, store: RunStore, options: HookOptions) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-ctx-"));
  try {
    const store = new RunStore(join(dir, ".notched", "claude-code"));
    const options: HookOptions = {
      projectRoot: dir,
      trackWorkingTree: false,
      setupRun: async () => ({ plan: true, supervise: false, gate: false, requirements: "advisory", notes: [SETUP_NOTE] }),
      planRun: async () => ({ requirements: [{ id: "fix-bug", description: "Fix the bug." }] }),
    };
    await fn(dir, store, options);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("contextTokens reads the last main-thread call's input, cache writes and cache reads, and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-ctx-"));
  try {
    const path = join(dir, "t.jsonl");
    writeFileSync(path, [
      assistant("a", { input_tokens: 5, cache_creation_input_tokens: 100, cache_read_input_tokens: 1_000, output_tokens: 50 }),
      JSON.stringify({ type: "user", message: { role: "user", content: "hello" } }),
      assistant("b", { input_tokens: 2, cache_creation_input_tokens: 300, cache_read_input_tokens: 150_000, output_tokens: 9 }),
      assistant("c", { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 9_000, output_tokens: 9 }, { isSidechain: true }),
      "{not json",
    ].join("\n"));
    assert.equal(await contextTokens(path), 150_302, "a subagent's call is not the session's context");
    assert.equal(await contextTokens(join(dir, "missing.jsonl")), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup notes are shown once per session, and again after a compaction or /clear", () =>
  withDir(async (dir, _store, options) => {
    const first = await runHook(submit(dir, "fix the bug"), options);
    assert.match(first.stdout!, /This run follows Test Profile/);
    assert.doesNotMatch(first.stdout!, /Same Profile and setup/);
    const second = await runHook(submit(dir, "and the other bug"), options);
    assert.doesNotMatch(second.stdout!, /This run follows/);
    assert.match(second.stdout!, /Same Profile and setup as earlier in this session\./);
    for (const source of ["compact", "clear"]) {
      await runHook(start(dir, source), options);
      const after = await runHook(submit(dir, `after ${source}`), options);
      assert.match(after.stdout!, /This run follows Test Profile/, `shown again after ${source}`);
    }
    await runHook(start(dir, "resume"), options);
    const resumed = await runHook(submit(dir, "after resume"), options);
    assert.doesNotMatch(resumed.stdout!, /This run follows/, "a resumed session still holds its earlier context");
  }));

test("a compaction during a run puts the run's to-dos and report path back; with no active run it adds nothing", () =>
  withDir(async (dir, _store, options) => {
    const runId = (await runHook(submit(dir, "fix the bug"), options)).record!.runId!;
    const compacted = await runHook(start(dir, "compact"), options);
    assert.equal(compacted.exitCode, HOOK_EXIT.proceed);
    assert.equal(compacted.record!.runId, runId);
    assert.equal(compacted.record!.source, "compact");
    assert.match(compacted.stdout!, new RegExp(`compacted while Notched run ${runId} was working`));
    assert.match(compacted.stdout!, /This run follows Test Profile/);
    assert.match(compacted.stdout!, /- fix-bug: Fix the bug\./);
    assert.match(compacted.stdout!, new RegExp(`reports/${runId}\\.json`));
    await runHook(stop(dir), options);
    const idle = await runHook(start(dir, "compact"), options);
    assert.equal(idle.stdout, undefined);
    const fresh = await runHook(start(dir, "startup"), options);
    assert.equal(fresh.stdout, undefined);
  }));

test("a finished task in a large session tells the user, not the agent, about /clear, at most once per cooldown", () =>
  withDir(async (dir, _store, options) => {
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, assistant("a", { input_tokens: 1, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 260_000, output_tokens: 10 }));
    let now = new Date("2026-12-06T10:00:00Z");
    const opts: HookOptions = { ...options, now: () => now };
    await runHook(submit(dir, "fix the bug", transcript), opts);
    const stopped = await runHook(stop(dir, transcript), opts);
    assert.equal(stopped.exitCode, HOOK_EXIT.proceed);
    const output = JSON.parse(stopped.stdout!) as { systemMessage: string };
    assert.match(output.systemMessage, /about 262k tokens/);
    assert.match(output.systemMessage, /\/clear/);
    assert.doesNotMatch(output.systemMessage, /secret words/);
    assert.equal(stopped.record!.contextTokens, 262_001);
    assert.equal(stopped.record!.contextHint, true);

    now = new Date("2026-12-06T10:10:00Z");
    await runHook(submit(dir, "next task", transcript), opts);
    const soon = await runHook(stop(dir, transcript), opts);
    assert.equal(soon.stdout, undefined, "within the cooldown");
    assert.equal(soon.record!.contextTokens, 262_001);

    now = new Date("2026-12-06T10:45:00Z");
    await runHook(submit(dir, "later task", transcript), opts);
    assert.ok((await runHook(stop(dir, transcript), opts)).stdout, "after the cooldown");

    now = new Date("2026-12-06T12:00:00Z");
    await runHook(submit(dir, "off", transcript), { ...opts, contextHint: false });
    assert.equal((await runHook(stop(dir, transcript), { ...opts, contextHint: false })).stdout, undefined, "turned off");
  }));

test("no /clear hint for a small context or when the stop did not finish the task", () =>
  withDir(async (dir, _store, options) => {
    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, assistant("a", { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 40_000, output_tokens: 10 }));
    await runHook(submit(dir, "fix the bug", transcript), options);
    const small = await runHook(stop(dir, transcript), options);
    assert.equal(small.stdout, undefined);
    assert.equal(small.record!.contextTokens, 40_001);

    writeFileSync(transcript, assistant("a", { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 400_000, output_tokens: 10 }));
    const blocking: HookOptions = { ...options, setupRun: async () => ({ plan: false, supervise: false, gate: true, requirements: "required" }), stopGate: async () => ({ verdict: "FAIL", reasons: ["checks fail"] }) };
    await runHook(submit(dir, "fix it", transcript), blocking);
    const blocked = await runHook(stop(dir, transcript), blocking);
    assert.equal(blocked.exitCode, HOOK_EXIT.block);
    assert.doesNotMatch(blocked.stdout ?? "", /systemMessage/);
  }));

test("concise replies are asked for once per fresh context, never with each prompt, and only when turned on", () =>
  withDir(async (dir, _store, options) => {
    const concise: HookOptions = { ...options, replyStyle: "concise" };
    for (const source of ["startup", "clear", "compact"]) {
      assert.match((await runHook(start(dir, source), concise)).stdout ?? "", /concise replies/, source);
    }
    assert.equal((await runHook(start(dir, "resume"), concise)).stdout, undefined, "a resumed session still holds it");
    assert.equal((await runHook(start(dir, "startup"), { ...options, replyStyle: "normal" })).stdout, undefined);
    assert.equal((await runHook(start(dir, "startup"), options)).stdout, undefined, "off by default (no settings file)");
    const prompt = await runHook(submit(dir, "fix the bug"), concise);
    assert.doesNotMatch(prompt.stdout!, /concise replies/);
    const compacted = await runHook(start(dir, "compact"), concise);
    assert.match(compacted.stdout!, /- fix-bug: Fix the bug\.[\s\S]*concise replies/, "with a run's state put back, both");
  }));

test("the reply style is read from Notched's per-machine folder, and anything but a valid 'concise' file is normal", async () => {
  const home = mkdtempSync(join(tmpdir(), "notched-home-"));
  try {
    const environment = { ...process.env, NOTCHED_HOME: home };
    assert.equal(await readReplyStyle(environment), "normal");
    await writeReplyStyle("concise", environment);
    assert.equal(await readReplyStyle(environment), "concise");
    writeFileSync(replyStylePath(environment), "{not json");
    assert.equal(await readReplyStyle(environment), "normal");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
