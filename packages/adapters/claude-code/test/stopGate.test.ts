import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, runHook, type StopGateContext, type StopGateOutcome } from "@notched/adapter-claude-code";

const prompt = (dir: string) => JSON.stringify({ session_id: "g", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "fix the bug" });
const edit = (dir: string) => JSON.stringify({ session_id: "g", hook_event_name: "PostToolUse", cwd: dir, tool_name: "Edit", tool_input: { file_path: join(dir, "a.ts") } });
const stop = (dir: string, active = false) => JSON.stringify({ session_id: "g", hook_event_name: "Stop", cwd: dir, stop_hook_active: active });

async function withProject(fn: (dir: string, store: RunStore) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-gate-"));
  try {
    await fn(dir, new RunStore(join(dir, ".notched", "claude-code")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a failing gate blocks the stop with reasons and keeps the run active", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    await runHook(edit(dir), { projectRoot: dir });
    const seen: StopGateContext[] = [];
    const stopGate = async (context: StopGateContext): Promise<StopGateOutcome> => {
      seen.push(context);
      return { verdict: "FAIL", reasons: ["Check 'test-suite' failed with exit code 1."] };
    };
    const result = await runHook(stop(dir), { projectRoot: dir, stopGate });
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate FAIL: this task is not done yet \(block 1 of 3\)/);
    assert.match(result.stderr!, /test-suite/);
    assert.equal(seen[0]!.attempt, 1);
    assert.deepEqual(seen[0]!.events.map((event) => event.tool ?? event.event), ["UserPromptSubmit", "Edit"]);
    const run = await store.loadRun(runId);
    assert.equal(run?.status, "active");
    assert.equal(run?.gate?.blocks, 1);
  }));

test("a block names the agent's own work that is still running, and changes nothing else", () =>
  withProject(async (dir, store) => {
    const task = (description: string, status = "running") => ({ id: "b1", type: "shell", status, description, command: "SECRET-COMMAND" });
    const stopWith = (background_tasks?: unknown) => JSON.stringify({ ...JSON.parse(stop(dir)), ...(background_tasks === undefined ? {} : { background_tasks }) });
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "FAIL", reasons: ["not yet"] });
    // The same three stops with and without running work: same exits, same blocks, same ending.
    const play = async (tasks?: unknown) => {
      const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
      const results = [];
      for (let n = 0; n < 3; n += 1) results.push(await runHook(stopWith(tasks), { projectRoot: dir, stopGate }));
      const run = await store.loadRun(runId);
      return { first: results[0]!.stderr!.replaceAll(runId, "RUN"), same: { exits: results.map((result) => result.exitCode), blocks: run?.gate?.blocks, end: run?.endReason, verdict: run?.gate?.lastVerdict } };
    };
    const without = await play();
    const running = await play([task("Run  the\ntests"), task("Lint", "completed")]);
    assert.match(running.first, /Still running, started by you: "Run the tests"\. .*wait until it ends/);
    assert.doesNotMatch(running.first, /Lint|SECRET-COMMAND/);
    assert.deepEqual(running.same, without.same);
    assert.equal(without.same.end, "gate-failed");
    for (const none of [[], [task("Lint", "completed")], "nonsense", [null, 3]]) assert.equal((await play(none)).first, without.first);
    const many = await play([task("one"), task("two"), task("three"), task("four"), task("x".repeat(300))]);
    assert.match(many.first, /"one", "two", "three" and 2 more/);
    const log = readFileSync(join(dir, ".notched", "claude-code", "g.jsonl"), "utf8");
    assert.doesNotMatch(log, /Run the|SECRET-COMMAND|background_tasks/, "never written to the event log");
  }));

test("running work is not named when nothing is the agent's to fix, or when the gate passes", () =>
  withProject(async (dir) => {
    const input = JSON.stringify({ ...JSON.parse(stop(dir)), background_tasks: [{ id: "b", type: "shell", status: "running", description: "Dev server" }] });
    for (const extra of [{ othersOnly: true }, { setupOnly: true }]) {
      await runHook(prompt(dir), { projectRoot: dir });
      const blocked = await runHook(input, { projectRoot: dir, stopGate: async () => ({ verdict: "UNKNOWN", reasons: ["not yet"], ...extra }) });
      assert.equal(blocked.exitCode, HOOK_EXIT.block);
      assert.doesNotMatch(blocked.stderr!, /Still running/);
    }
    await runHook(prompt(dir), { projectRoot: dir });
    const passed = await runHook(input, { projectRoot: dir, stopGate: async () => ({ verdict: "PASS", reasons: [] }) });
    assert.equal(passed.exitCode, HOOK_EXIT.proceed);
  }));

test("the gate gets exactly this run's events, whatever else is in the session's log", () =>
  withProject(async (dir) => {
    const log = join(dir, ".notched", "claude-code", "g.jsonl");
    const other = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    await runHook(edit(dir), { projectRoot: dir });
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    await runHook(edit(dir), { projectRoot: dir });
    const own = { schema: "notched.claude-code.event/1", receivedAt: "2026-12-23T19:00:00.000Z", sessionId: "g", event: "PostToolUse", decision: "observed", runId };
    appendFileSync(log, [
      JSON.stringify({ ...own, runId: other, reason: `mentions ${runId} and ${runId}` }),
      `{"runId":"${runId}", broken`,
      "",
      JSON.stringify({ ...own, schema: "another/1", tool: "WrongSchema" }),
      JSON.stringify({ ...own, tool: "Café", reason: `says ${runId} again` }),
      JSON.stringify({ ...own, tool: "NoNewlineAfter" }),
    ].join("\n"));
    let seen: string[] = [];
    await runHook(stop(dir), { projectRoot: dir, stopGate: async (context) => {
      seen = context.events.map((event) => event.tool ?? event.event);
      return { verdict: "PASS", reasons: [] };
    } });
    assert.deepEqual(seen, ["UserPromptSubmit", "Edit", "Café", "NoNewlineAfter"]);
  }));

test("the log says whether the gate held the agent or let it go, and why", () =>
  withProject(async (dir) => {
    await runHook(prompt(dir), { projectRoot: dir });
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "FAIL", reasons: ["a private detail"] });
    for (let n = 0; n < 2; n += 1) await runHook(stop(dir), { projectRoot: dir, stopGate, maxGateBlocks: 1 });
    await runHook(prompt(dir), { projectRoot: dir });
    await runHook(stop(dir), { projectRoot: dir, stopGate: async () => ({ verdict: "PASS", reasons: [] }) });
    const text = readFileSync(join(dir, ".notched", "claude-code", "g.jsonl"), "utf8");
    const stops = text.trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.event === "Stop");
    assert.deepEqual(stops.map((line) => [line.gateVerdict, line.decision, line.reason]), [
      ["FAIL", "denied", "Notched Gate FAIL: this task is not done yet (block 1 of 1)."],
      ["FAIL", "observed", "Gate FAIL after 1 blocks; Claude was allowed to stop."],
      ["PASS", "observed", undefined],
    ]);
    assert.doesNotMatch(text, /a private detail/);
  }));

test("the loop guard lets Claude stop after the block limit and ends the run as gate-failed", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "UNKNOWN", reasons: ["Check timed out."] });
    const options = { projectRoot: dir, stopGate, maxGateBlocks: 2 };
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.block);
    await runHook(edit(dir), options);
    assert.equal((await runHook(stop(dir, true), options)).exitCode, HOOK_EXIT.block);
    await runHook(edit(dir), options);
    const third = await runHook(stop(dir, true), options);
    assert.equal(third.exitCode, HOOK_EXIT.proceed);
    const run = await store.loadRun(runId);
    assert.equal(run?.status, "ended");
    assert.equal(run?.endReason, "gate-failed");
    assert.equal(run?.gate?.lastVerdict, "UNKNOWN");
  }));

test("PASS and SKIPPED end the run normally; a crashing gate is UNKNOWN and blocks", () =>
  withProject(async (dir, store) => {
    for (const verdict of ["PASS", "SKIPPED"] as const) {
      const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
      const result = await runHook(stop(dir), { projectRoot: dir, stopGate: async () => ({ verdict, reasons: [], receiptPath: "r.json" }) });
      assert.equal(result.exitCode, HOOK_EXIT.proceed, verdict);
      const run = await store.loadRun(runId);
      assert.equal(run?.endReason, "stopped");
      assert.equal(run?.gate?.lastVerdict, verdict);
    }
    await runHook(prompt(dir), { projectRoot: dir });
    const crashed = await runHook(stop(dir), { projectRoot: dir, stopGate: async () => { throw new Error("boom"); } });
    assert.equal(crashed.exitCode, HOOK_EXIT.block);
    assert.match(crashed.stderr!, /Stop gate itself failed: boom/);
  }));

test("a Stop with no active run is observed and never gated", () =>
  withProject(async (dir) => {
    let called = false;
    const result = await runHook(stop(dir), { projectRoot: dir, stopGate: async () => { called = true; return { verdict: "FAIL", reasons: [] }; } });
    assert.equal(result.exitCode, HOOK_EXIT.proceed);
    assert.equal(called, false);
  }));

test("the stuck guard ends the run after two blocks with the same result, and warns on the second", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    let attempt = 0;
    // Same failing check every time; only the wording and receipt path change, as they do between real attempts.
    const stopGate = async (): Promise<StopGateOutcome> => {
      attempt += 1;
      return { verdict: "FAIL", reasons: [`Check 'unit' failed (attempt ${attempt}).`, `Receipt: r${attempt}.json`], repeatKey: "FAIL\ncheck:unit:FAIL" };
    };
    const options = { projectRoot: dir, stopGate };
    const first = await runHook(stop(dir), options);
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.doesNotMatch(first.stderr!, /same result as your last attempt/);
    await runHook(edit(dir), options);
    const second = await runHook(stop(dir, true), options);
    assert.equal(second.exitCode, HOOK_EXIT.block);
    assert.match(second.stderr!, /same result as your last attempt/);
    await runHook(edit(dir), options);
    const third = await runHook(stop(dir, true), options);
    assert.equal(third.exitCode, HOOK_EXIT.proceed);
    assert.match(third.record!.reason!, /same result 3 times in a row/);
    const run = await store.loadRun(runId);
    assert.equal(run?.endReason, "gate-failed");
    assert.equal(run?.gate?.repeats, 3);
  }));

test("an agent that did nothing since its last stop is let go when the result is the same, never passed", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    let repeatKey = "one";
    const options = { projectRoot: dir, stopGate: async (): Promise<StopGateOutcome> => ({ verdict: "FAIL", reasons: ["not yet"], repeatKey }) };
    await runHook(edit(dir), options);
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.block);
    repeatKey = "two";
    assert.equal((await runHook(stop(dir, true), options)).exitCode, HOOK_EXIT.block, "another result is news to the agent");
    const read = JSON.stringify({ session_id: "g", hook_event_name: "PostToolUse", cwd: dir, tool_name: "WebFetch", tool_input: { url: "x" } });
    repeatKey = "three";
    assert.equal((await runHook(stop(dir, true), { ...options, maxGateBlocks: 9 })).exitCode, HOOK_EXIT.block);
    await runHook(read, options);
    assert.equal((await runHook(stop(dir, true), { ...options, maxGateBlocks: 9 })).exitCode, HOOK_EXIT.block, "any tool call counts as doing something");
    const last = await runHook(stop(dir, true), { ...options, maxGateBlocks: 9, maxRepeatBlocks: 5 });
    assert.equal(last.exitCode, HOOK_EXIT.proceed);
    assert.match(last.record!.reason!, /\(nothing was done in between\); Claude was allowed to stop/);
    const run = await store.loadRun(runId);
    assert.equal(run?.endReason, "gate-failed");
    assert.equal(run?.gate?.lastVerdict, "FAIL");
  }));

test("a failure that points only at others' changes blocks once, then the same result lets Claude stop", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "FAIL", reasons: ["Check 'typecheck' failed."], repeatKey: "FAIL\ncheck:typecheck:FAIL", othersOnly: true });
    const options = { projectRoot: dir, stopGate };
    const first = await runHook(stop(dir), options);
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr!, /points only at files changed outside your file tools.*Do not edit their files/);
    const second = await runHook(stop(dir, true), options);
    assert.equal(second.exitCode, HOOK_EXIT.proceed);
    assert.match(second.record!.reason!, /same result 2 times in a row \(the failure points only at files changed outside/);
    const run = await store.loadRun(runId);
    assert.equal(run?.endReason, "gate-failed", "the verdict is unchanged: the run still ends as failed");
    assert.equal(run?.gate?.lastVerdict, "FAIL");
  }));

test("a changed result resets the stuck guard; the block limit still applies", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    const keys = ["a", "a", "b", "b"];
    let attempt = 0;
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "FAIL", reasons: ["x"], repeatKey: keys[attempt++]! });
    const options = { projectRoot: dir, stopGate };
    for (let index = 0; index < 3; index += 1) {
      assert.equal((await runHook(stop(dir, index > 0), options)).exitCode, HOOK_EXIT.block, `attempt ${index + 1}`);
      await runHook(edit(dir), options);
    }
    // Attempt 4: blocks already at the limit of 3.
    assert.equal((await runHook(stop(dir, true), options)).exitCode, HOOK_EXIT.proceed);
    assert.equal((await store.loadRun(runId))?.endReason, "gate-failed");
  }));

test("a run whose setup has no gate step is never gated", () =>
  withProject(async (dir, store) => {
    let called = false;
    const options = {
      projectRoot: dir,
      setupRun: async () => ({ plan: false, supervise: false, gate: false, requirements: "required" as const }),
      stopGate: async (): Promise<StopGateOutcome> => {
        called = true;
        return { verdict: "FAIL", reasons: [] };
      },
    };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    const result = await runHook(stop(dir), options);
    assert.equal(result.exitCode, HOOK_EXIT.proceed);
    assert.equal(called, false);
    const run = await store.loadRun(runId);
    assert.equal(run?.endReason, "stopped");
    assert.equal(run?.gate?.lastVerdict, "SKIPPED");
  }));

test("the planner sees the run's setup, so an edition that plans needs no --council flag", () =>
  withProject(async (dir) => {
    const seen: Array<string | undefined> = [];
    const options = {
      projectRoot: dir,
      setupRun: async () => ({ plan: true, supervise: false, gate: true, requirements: "advisory" as const }),
      planRun: async (run: { setup?: { requirements: string } }) => {
        seen.push(run.setup?.requirements);
        return { requirements: [] };
      },
    };
    await runHook(prompt(dir), options);
    assert.deepEqual(seen, ["advisory"]);
  }));

test("the first run in a project writes .notched/.gitignore so records never show as changes, and keeps an existing one", () =>
  withProject(async (dir) => {
    await runHook(prompt(dir), { projectRoot: dir });
    const ignore = join(dir, ".notched", ".gitignore");
    assert.match(readFileSync(ignore, "utf8"), /^\*$/m);
    writeFileSync(ignore, "custom\n");
    await runHook(prompt(dir), { projectRoot: dir });
    assert.equal(readFileSync(ignore, "utf8"), "custom\n");
  }));

const MISSING_CHECK = "Notched could not check this work: the Profile requires the check(s) test, and Notched has none to run for it.";

test("a required check the project does not have is said once, then Claude may stop; the run is never a pass", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "UNKNOWN", reasons: [MISSING_CHECK], repeatKey: "UNKNOWN\nflow:profile-checks:UNKNOWN", setupOnly: true });
    const options = { projectRoot: dir, stopGate };
    const first = await runHook(stop(dir), options);
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr!, /Nothing here is yours to fix\. Tell the user/);
    assert.match(first.stderr!, /do not tell the user that Notched verified this work/);
    assert.doesNotMatch(first.stderr!, /Fix these, then finish again/);
    assert.equal((await runHook(stop(dir, true), options)).exitCode, HOOK_EXIT.proceed);
    const run = await store.loadRun(runId);
    assert.equal(run?.endReason, "gate-failed");
    assert.equal(run?.gate?.lastVerdict, "UNKNOWN");
  }));

test("a missing check already named beside a real failure costs no further block once that failure is fixed", () =>
  withProject(async (dir) => {
    await runHook(prompt(dir), { projectRoot: dir });
    let attempt = 0;
    const stopGate = async (): Promise<StopGateOutcome> => {
      attempt += 1;
      return attempt === 1
        ? { verdict: "FAIL", reasons: ["Requirement 'a' is FAIL: not done", MISSING_CHECK, "Receipt: r1.json"], repeatKey: "FAIL\nrequirement:a:FAIL\nflow:profile-checks:UNKNOWN" }
        : { verdict: "UNKNOWN", reasons: [MISSING_CHECK, `Receipt: r${attempt}.json`], repeatKey: "UNKNOWN\nflow:profile-checks:UNKNOWN", setupOnly: true };
    };
    const options = { projectRoot: dir, stopGate };
    const first = await runHook(stop(dir), options);
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr!, /Fix these, then finish again/);
    const second = await runHook(stop(dir, true), options);
    assert.equal(second.exitCode, HOOK_EXIT.proceed);
    assert.match(second.record!.reason!, /only a required check Notched has nothing to run for is left/);
  }));

test("the first failing block says that reporting a blocker is an accepted answer, and holding stays as it was", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    const options = { projectRoot: dir, stopGate: async (): Promise<StopGateOutcome> => ({ verdict: "FAIL", reasons: ["Check 'unit' failed."] }) };
    const first = await runHook(stop(dir), options);
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr!, /without weakening a test or special-casing it, stop and tell the user what blocks you: that is an accepted answer/);
    assert.match(first.stderr!, /may hold you once more/);
    // Said once: the second block has its own warning, and a third stop is let through as failed, as before.
    await runHook(edit(dir), options);
    const second = await runHook(stop(dir, true), options);
    assert.equal(second.exitCode, HOOK_EXIT.block);
    assert.doesNotMatch(second.stderr!, /accepted answer/);
    await runHook(edit(dir), options);
    assert.equal((await runHook(stop(dir, true), options)).exitCode, HOOK_EXIT.proceed);
    assert.equal((await store.loadRun(runId))?.endReason, "gate-failed");
  }));

const userSees = (result: { stdout?: string }): string | undefined => result.stdout === undefined ? undefined : (JSON.parse(result.stdout) as { systemMessage: string }).systemMessage;

test("the user sees that the checks passed, and only when checks really ran", () =>
  withProject(async (dir) => {
    const play = async (outcome: StopGateOutcome) => {
      await runHook(prompt(dir), { projectRoot: dir });
      return userSees(await runHook(stop(dir), { projectRoot: dir, stopGate: async () => outcome }));
    };
    assert.equal(await play({ verdict: "PASS", reasons: [], passedChecks: ["npm run test", "npm run typecheck"] }), "Notched: checks passed (npm run test, npm run typecheck).");
    assert.equal(await play({ verdict: "PASS", reasons: [] }), undefined, "no check ran, so no claim that one passed");
    assert.equal(await play({ verdict: "SKIPPED", reasons: ["nothing changed"] }), undefined, "a question stays quiet");
  }));

test("when the agent is let go without a pass, the user is told it did not pass and why", () =>
  withProject(async (dir) => {
    const play = async (verdict: "FAIL" | "UNKNOWN") => {
      const options = { projectRoot: dir, stopGate: async (): Promise<StopGateOutcome> => ({ verdict, reasons: ["Check 'test' failed.", "Requirement 'a' is UNKNOWN.", "Receipt: r.json"], receiptPath: "r.json", passedChecks: ["npm run lint"] }) };
      await runHook(prompt(dir), options);
      const held = await runHook(stop(dir), options);
      assert.equal(held.exitCode, HOOK_EXIT.block);
      assert.equal(held.stdout, undefined, "still working: nothing to tell the user yet");
      const gone = await runHook(stop(dir, true), options);
      assert.equal(gone.exitCode, HOOK_EXIT.proceed);
      return userSees(gone);
    };
    assert.equal(await play("FAIL"), "Notched: this work is NOT passed. Check 'test' failed. (and 1 more) Receipt: r.json");
    assert.equal(await play("UNKNOWN"), "Notched: this work is NOT verified. Check 'test' failed. (and 1 more) Receipt: r.json");
  }));

test("a project with nothing to check says so once per session, never as a pass", () =>
  withProject(async (dir) => {
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "SKIPPED", reasons: ["No checks to run."], nothingToCheck: true });
    const seen: Array<string | undefined> = [];
    for (let run = 0; run < 3; run += 1) {
      await runHook(prompt(dir), { projectRoot: dir });
      seen.push(userSees(await runHook(stop(dir), { projectRoot: dir, stopGate })));
    }
    assert.match(seen[0]!, /^Notched: nothing was checked\. This project has no tests or type check/);
    assert.doesNotMatch(seen[0]!, /pass/i);
    assert.deepEqual(seen.slice(1), [undefined, undefined]);
  }));

test("a message for the user at a session's start travels in one answer with what the agent is told", () =>
  withProject(async (dir) => {
    const start = JSON.stringify({ session_id: "g", hook_event_name: "SessionStart", cwd: dir, source: "startup" });
    const answer = JSON.parse((await runHook(start, { projectRoot: dir, sessionNotice: "hello", replyStyle: "concise" })).stdout!);
    assert.equal(answer.systemMessage, "hello");
    assert.equal(answer.hookSpecificOutput.hookEventName, "SessionStart");
    assert.ok(answer.hookSpecificOutput.additionalContext.length > 0);
  }));
