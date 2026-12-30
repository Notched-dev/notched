// A message the user sends while the agent is still working joins the active run: its to-dos are added, and the run's
// earlier to-dos, report and Stop gate still apply. Claude Code shows such a message in its transcript as an "enqueue"
// queue line that is never "dequeue"d before the hook runs (observed in Claude Code 2.1).
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RunStore, isMidTurnMessage, runHook, type HookOptions, type PlanContext } from "@notched/adapter-claude-code";

const queue = (operation: string, content: string, extra: Record<string, unknown> = {}) => `${JSON.stringify({ type: "queue-operation", operation, timestamp: "2026-12-05T10:00:00.000Z", sessionId: "mt", content, ...extra })}\n`;
const DEQUEUE = `${JSON.stringify({ type: "queue-operation", operation: "dequeue", sessionId: "mt" })}\n`;
const userLine = (text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;

interface Harness { dir: string; transcript: string; store: RunStore; options: HookOptions; contexts: PlanContext[] }

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-midturn-"));
  try {
    const transcript = join(dir, "transcript.jsonl");
    writeFileSync(transcript, "");
    const h: Harness = { dir, transcript, store: new RunStore(join(dir, ".notched", "claude-code")), options: {}, contexts: [] };
    h.options = {
      projectRoot: dir,
      trackWorkingTree: false,
      planRun: async (_run, prompt, context) => {
        h.contexts.push(context);
        return prompt.startsWith("also")
          ? { requirements: [{ id: "fix-bug", description: "Fix the other bug." }, { id: "add-test", description: "Add a test." }], contextLines: ["Council planned 2."] }
          : { requirements: [{ id: "fix-bug", description: "Fix the bug." }] };
      },
    };
    await fn(h);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A prompt as Claude Code writes it: a turn's prompt is enqueued and dequeued; a mid-turn message only enqueued. */
function submit(h: Harness, text: string, midTurn: boolean): string {
  appendFileSync(h.transcript, queue("enqueue", text));
  // A real dequeue line names no content: it takes the oldest queued prompt.
  if (!midTurn) appendFileSync(h.transcript, DEQUEUE + userLine(text));
  return JSON.stringify({ session_id: "mt", hook_event_name: "UserPromptSubmit", cwd: h.dir, prompt: text, transcript_path: h.transcript });
}

test("a mid-turn message is an enqueue with no dequeue after it; anything else is a new turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-midturn-"));
  try {
    const file = join(dir, "t.jsonl");
    writeFileSync(file, queue("enqueue", "go on") + DEQUEUE + userLine("go on") + queue("enqueue", "also this"));
    assert.equal(await isMidTurnMessage(file, "also this"), true);
    assert.equal(await isMidTurnMessage(file, "go on"), false, "dequeued: a new turn");
    appendFileSync(file, queue("remove", "also this", { reason: "absorbed_mid_turn" }));
    assert.equal(await isMidTurnMessage(file, "also this"), false, "the last queue line for it decides");
    assert.equal(await isMidTurnMessage(file, "never queued"), false);
    assert.equal(await isMidTurnMessage(join(dir, "missing.jsonl"), "also this"), false, "no transcript: a new turn");
    writeFileSync(file, "not json\n" + queue("enqueue", "also this"));
    assert.equal(await isMidTurnMessage(file, "also this"), true, "a broken line is skipped");
    // Two messages queued while working, then the first absorbed: the second is still mid-turn. A dequeue read before
    // its enqueue (the tail starts mid-file) takes nothing.
    writeFileSync(file, DEQUEUE + queue("enqueue", "one") + queue("enqueue", "two") + queue("remove", "one", { reason: "absorbed_mid_turn" }));
    assert.equal(await isMidTurnMessage(file, "two"), true);
    assert.equal(await isMidTurnMessage(file, "one"), false);
    // The same words sent again as a new turn: enqueued and dequeued, so not mid-turn.
    writeFileSync(file, queue("enqueue", "go on") + DEQUEUE + queue("enqueue", "go on") + DEQUEUE);
    assert.equal(await isMidTurnMessage(file, "go on"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mid-turn message joins the active run: same run, its to-dos added with distinct ids, planned as message 1", () =>
  withHarness(async (h) => {
    const first = await runHook(submit(h, "fix the bug", false), h.options);
    const runId = first.record!.runId!;
    const joined = await runHook(submit(h, "also fix the other bug and add a test", true), h.options);
    assert.equal(joined.record!.runId, runId, "no new run");
    assert.match(joined.stdout ?? "", /joins this run instead of starting a new one/);
    assert.match(joined.stdout ?? "", /Council planned 2\./);
    const run = (await h.store.loadRun(runId))!;
    assert.equal(run.status, "active");
    assert.deepEqual(run.requirements?.map((item) => item.id), ["fix-bug", "fix-bug-2", "add-test"]);
    assert.equal(run.messages?.length, 1);
    assert.deepEqual(run.messages![0]!.requirementIds, ["fix-bug-2", "add-test"]);
    assert.equal(typeof run.messages![0]!.sha256, "string");
    assert.ok(!JSON.stringify(run).includes("also fix the other bug"), "the message text is never stored");
    assert.deepEqual(h.contexts.map((context) => context.message), [undefined, 1]);
    for (const id of ["fix-bug", "fix-bug-2", "add-test"]) assert.match(joined.stdout ?? "", new RegExp(`- ${id}:`), "all of the run's to-dos are repeated");
  }));

test("a mid-turn message after the agent stopped, or a normal next prompt, starts a new run as before", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h, "fix the bug", false), h.options)).record!.runId!;
    await runHook(JSON.stringify({ session_id: "mt", hook_event_name: "Stop", cwd: h.dir, stop_hook_active: false }), h.options);
    const late = await runHook(submit(h, "also add a test", true), h.options);
    assert.notEqual(late.record!.runId, runId, "nothing active to join");
    appendFileSync(h.transcript, DEQUEUE); // Claude Code takes the queued message off the queue as the next turn
    const next = await runHook(submit(h, "now refactor it", false), h.options);
    assert.notEqual(next.record!.runId, late.record!.runId);
    assert.equal((await h.store.loadRun(late.record!.runId!))!.endReason, "superseded");
  }));

test("joining can be turned off, and a message whose planning fails keeps the run's earlier to-dos", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h, "fix the bug", false), h.options)).record!.runId!;
    const failing: HookOptions = { ...h.options, planRun: async () => { throw new Error("provider down"); } };
    const joined = await runHook(submit(h, "also add a test", true), failing);
    assert.equal(joined.record!.runId, runId);
    assert.match(joined.stdout ?? "", /Planning this message failed: provider down\. The run's earlier to-dos still apply\./);
    const run = (await h.store.loadRun(runId))!;
    assert.deepEqual(run.requirements?.map((item) => item.id), ["fix-bug"]);
    assert.match(run.messages![0]!.planProblem ?? "", /provider down/);
    const off = await runHook(submit(h, "also one more thing", true), { ...h.options, joinMidTurnMessages: false });
    assert.notEqual(off.record!.runId, runId);
  }));

test("'skip notched:' sent while working is not planned but the run stays checked; real work sent during a skipped message gets a run of its own", () =>
  withHarness(async (h) => {
    const runId = (await runHook(submit(h, "fix the bug", false), h.options)).record!.runId!;
    const joined = await runHook(submit(h, "skip notched: are you almost done?", true), h.options);
    assert.equal(joined.record!.runId, runId);
    assert.match(joined.stdout ?? "", /left Notched out of this message.*still checked/);
    assert.equal(h.contexts.length, 1, "the message was not planned");
    const run = (await h.store.loadRun(runId))!;
    assert.notEqual(run.setup?.gate, false);
    assert.deepEqual(run.requirements?.map((item) => item.id), ["fix-bug"]);
    appendFileSync(h.transcript, queue("remove", "skip notched: are you almost done?", { reason: "absorbed_mid_turn" }));
    const skipped = (await runHook(submit(h, "skip notched: what time is it?", false), h.options)).record!.runId!;
    assert.equal((await h.store.loadRun(skipped))!.setup?.skippedByUser, true);
    const work = (await runHook(submit(h, "also fix the other bug", true), h.options)).record!.runId!;
    assert.notEqual(work, skipped);
    assert.equal((await h.store.loadRun(work))!.setup?.skippedByUser, undefined);
  }));

test("a to-do the user's newer message changed is replaced by the new one, stays on the run, and is never dropped without one", () =>
  withHarness(async (h) => {
    const plans = [
      { requirements: [{ id: "dragon-place", description: "The dragon is a place." }, { id: "add-shop", description: "Add a shop." }] },
      { requirements: [{ id: "dragon-boss", description: "The dragon is the boss." }], replaces: [{ oldId: "dragon-place", newId: "dragon-boss" }, { oldId: "add-shop", newId: "not-planned" }] },
      { requirements: [{ id: "dragon-place", description: "The dragon is a place after all." }], replaces: [{ oldId: "dragon-boss", newId: "dragon-place" }] },
    ];
    const options: HookOptions = { ...h.options, planRun: async () => plans.shift()! };
    const runId = (await runHook(submit(h, "make the dragon a place, and add a shop", false), options)).record!.runId!;
    const joined = await runHook(submit(h, "or no, the dragon is the boss", true), options);
    assert.match(joined.stdout ?? "", /The user's message changed 'dragon-place', so 'dragon-boss' takes its place\. Leave 'dragon-place' out of your report\./);
    assert.doesNotMatch(joined.stdout ?? "", /- dragon-place:/);
    const run = (await h.store.loadRun(runId))!;
    assert.deepEqual(run.requirements?.map((item) => item.id), ["add-shop", "dragon-boss"], "a to-do whose replacement was not planned stays");
    assert.deepEqual(run.replacedRequirements?.map(({ id, replacedBy, messageSha256 }) => ({ id, replacedBy, messageSha256 })), [{ id: "dragon-place", replacedBy: "dragon-boss", messageSha256: run.messages![0]!.sha256 }]);
    await runHook(submit(h, "sorry, a place after all", true), options);
    const again = (await h.store.loadRun(runId))!;
    assert.deepEqual(again.requirements?.map((item) => item.id), ["add-shop", "dragon-place-2"], "an id that was replaced is not used again");
    assert.deepEqual(again.replacedRequirements?.map((item) => item.replacedBy), ["dragon-boss", "dragon-place-2"]);
  }));
