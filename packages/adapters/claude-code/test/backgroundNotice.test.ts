// A background task's result (Claude Code's <task-notification> prompt) continues the run that started the work: it
// never supersedes it, and after a passing stop it reopens it, so the run's to-dos, report and gate still apply.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, isBackgroundNotice, runHook, type HookOptions, type StopGateContext, type StopGateOutcome } from "@notched/adapter-claude-code";

const NOTICE = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command \"Run the tests\" completed (exit code 0)</summary>\n</task-notification>";
const submit = (dir: string, text: string) => JSON.stringify({ session_id: "bg", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: text });
const edit = (dir: string) => JSON.stringify({ session_id: "bg", hook_event_name: "PostToolUse", cwd: dir, tool_name: "Edit", tool_input: { file_path: join(dir, "a.ts") } });
const stop = (dir: string) => JSON.stringify({ session_id: "bg", hook_event_name: "Stop", cwd: dir, stop_hook_active: false });

interface Harness {
  dir: string;
  store: RunStore;
  options: HookOptions;
  planned: number;
  gates: StopGateContext[];
  verdict: StopGateOutcome["verdict"];
  ended: Array<{ runId: string; reason: string }>;
}

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-bg-"));
  try {
    const h: Harness = { dir, store: new RunStore(join(dir, ".notched", "claude-code")), options: {}, planned: 0, gates: [], verdict: "PASS", ended: [] };
    h.options = {
      projectRoot: dir,
      trackWorkingTree: false,
      planRun: async () => {
        h.planned += 1;
        return { requirements: [{ id: "fix-bug", description: "Fix the bug." }] };
      },
      stopGate: async (context) => {
        h.gates.push(context);
        return { verdict: h.verdict, reasons: h.verdict === "PASS" ? [] : ["not yet"], receiptPath: `.notched/claude-code/receipts/${context.run.runId}.attempt-${context.attempt}.receipt.json` };
      },
      onRunEnding: async (run, reason) => {
        h.ended.push({ runId: run.runId, reason });
        return undefined;
      },
    };
    await fn(h);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a background notice is only <task-notification> blocks; the user's own words make it a request", () => {
  assert.equal(isBackgroundNotice(NOTICE), true);
  assert.equal(isBackgroundNotice(`${NOTICE}\n${NOTICE}\n`), true);
  assert.equal(isBackgroundNotice(`${NOTICE}\nalso fix the login form`), false);
  assert.equal(isBackgroundNotice(""), false);
});

test("mid-turn, a background result continues the active run: no new run, nothing planned, the to-dos not repeated", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h.dir, "fix the bug"), h.options)).record!.runId!;
    assert.equal(h.planned, 1);
    const notice = await runHook(submit(h.dir, NOTICE), h.options);
    assert.equal(notice.exitCode, HOOK_EXIT.proceed);
    assert.equal(notice.record!.runId, runId, "the notice is recorded on the same run");
    assert.equal(h.planned, 1, "nothing is planned for a background result");
    assert.deepEqual(h.ended, [], "the run is not superseded");
    assert.match(notice.stdout!, new RegExp(`This prompt is Notched run ${runId}`));
    assert.match(notice.stdout!, /it continues this run, with the same to-dos and report\./);
    assert.doesNotMatch(notice.stdout!, /fix-bug/, "the to-dos are already in the agent's context");
    const run = await h.store.loadRun(runId);
    assert.equal(run?.status, "active");
    assert.deepEqual(run?.requirements, [{ id: "fix-bug", description: "Fix the bug." }], "the plan is kept");
    assert.equal(run?.continuedAt?.length, 1);
    assert.equal((await h.store.loadSession("bg"))?.runIds.length, 1);
  }));

test("after a passing stop, a background result reopens the run, and its next stop is a new gate attempt", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h.dir, "fix the bug"), h.options)).record!.runId!;
    await runHook(edit(h.dir), h.options);
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.proceed);
    assert.equal((await h.store.loadRun(runId))?.endReason, "stopped");

    const notice = await runHook(submit(h.dir, NOTICE), h.options);
    assert.equal(notice.record!.runId, runId);
    assert.match(notice.stdout!, /The run had stopped; its Stop gate runs again when you finish/);
    const reopened = await h.store.loadRun(runId);
    assert.equal(reopened?.status, "active");
    assert.equal(reopened?.endReason, undefined);
    assert.equal(reopened?.endedAt, undefined);
    assert.equal((await h.store.loadSession("bg"))?.activeRunId, runId);

    await runHook(edit(h.dir), h.options);
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.proceed);
    assert.deepEqual(h.gates.map((context) => context.attempt), [1, 2], "attempt 2, not a second attempt 1");
    assert.deepEqual(h.gates[1]!.events.map((event) => event.tool ?? event.event), ["UserPromptSubmit", "Edit", "Stop", "UserPromptSubmit", "Edit"], "the gate sees the whole run");
    const ended = await h.store.loadRun(runId);
    assert.equal(ended?.status, "ended");
    assert.equal(ended?.gate?.attempts, 2);
    assert.match(ended!.gate!.receiptPath!, /attempt-2\.receipt\.json$/);
  }));

test("a failing stop keeps counting attempts after a reopen: blocks and attempts are separate", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h.dir, "fix the bug"), h.options)).record!.runId!;
    await runHook(stop(h.dir), h.options);
    await runHook(submit(h.dir, NOTICE), h.options);
    h.verdict = "FAIL";
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.block);
    const run = await h.store.loadRun(runId);
    assert.deepEqual([run?.gate?.blocks, run?.gate?.attempts], [1, 2]);
    h.verdict = "PASS";
    await runHook(stop(h.dir), h.options);
    assert.deepEqual(h.gates.map((context) => context.attempt), [1, 2, 3]);
  }));

test("a run the gate gave up on is reopened by its background result and judged again", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h.dir, "fix the bug"), h.options)).record!.runId!;
    h.verdict = "FAIL";
    const giveUp = async () => {
      for (let n = 0; n < 6; n += 1) if ((await runHook(stop(h.dir), h.options)).exitCode === HOOK_EXIT.proceed) return n;
      throw new Error("the gate never gave up");
    };
    assert.ok(await giveUp() > 0, "the first failing stop holds the agent");
    assert.equal((await h.store.loadRun(runId))?.endReason, "gate-failed");

    const first = await runHook(submit(h.dir, NOTICE), h.options);
    assert.equal(first.record!.runId, runId, "the result belongs to the run that started the work");
    assert.match(first.stdout!, /with the same to-dos and report\. The run had stopped; its Stop gate runs again/);
    assert.equal(h.planned, 1);
    assert.equal((await h.store.loadRun(runId))?.status, "active");
    assert.equal(await giveUp(), 0, "still failing: checked again, not held again");
    assert.equal((await h.store.loadRun(runId))?.endReason, "gate-failed", "a failing run stays failed");

    await runHook(submit(h.dir, NOTICE), h.options);
    h.verdict = "PASS";
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.proceed);
    const run = await h.store.loadRun(runId);
    assert.equal(run?.endReason, "stopped");
    assert.equal(run?.gate?.lastVerdict, "PASS");
    assert.equal(new Set(h.gates.map((gate) => gate.attempt)).size, h.gates.length, "every attempt has its own number, so its own receipt");
    assert.equal((await h.store.loadSession("bg"))?.runIds.length, 1);
  }));

test("a run the gate gave up on stays closed when the user writes something new", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h.dir, "fix the bug"), h.options)).record!.runId!;
    h.verdict = "FAIL";
    for (let n = 0; n < 6 && (await runHook(stop(h.dir), h.options)).exitCode === HOOK_EXIT.block; n += 1);
    const next = await runHook(submit(h.dir, "now add a button"), h.options);
    assert.notEqual(next.record!.runId, runId);
    assert.equal((await h.store.loadRun(runId))?.endReason, "gate-failed");
  }));

test("a run that ended any other way is not reopened, and the user's own words always start a new run", () =>
  withHarness(async (h) => {
    // No run yet: a background result starts one, as any prompt does (and the planner, not the store, says why).
    const first = (await runHook(submit(h.dir, NOTICE), h.options)).record!.runId!;
    assert.equal(h.planned, 1);
    // The user's words with a notice around them are a request: a new run that supersedes the active one.
    const second = (await runHook(submit(h.dir, `${NOTICE}\nnow fix the login form`), h.options)).record!.runId!;
    assert.notEqual(second, first);
    assert.deepEqual(h.ended, [{ runId: first, reason: "superseded" }]);
    // A run that ended because the session ended is not reopened.
    await runHook(JSON.stringify({ session_id: "bg", hook_event_name: "SessionEnd", cwd: h.dir }), h.options);
    const third = (await runHook(submit(h.dir, NOTICE), h.options)).record!.runId!;
    assert.notEqual(third, second);
    assert.equal((await h.store.loadRun(second))?.endReason, "session-ended");
  }));
