import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("the loop guard lets Claude stop after the block limit and ends the run as gate-failed", () =>
  withProject(async (dir, store) => {
    const runId = (await runHook(prompt(dir), { projectRoot: dir })).record!.runId!;
    const stopGate = async (): Promise<StopGateOutcome> => ({ verdict: "UNKNOWN", reasons: ["Check timed out."] });
    const options = { projectRoot: dir, stopGate, maxGateBlocks: 2 };
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.block);
    assert.equal((await runHook(stop(dir, true), options)).exitCode, HOOK_EXIT.block);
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
    const second = await runHook(stop(dir, true), options);
    assert.equal(second.exitCode, HOOK_EXIT.block);
    assert.match(second.stderr!, /same result as your last attempt/);
    const third = await runHook(stop(dir, true), options);
    assert.equal(third.exitCode, HOOK_EXIT.proceed);
    assert.match(third.record!.reason!, /same result 3 times in a row/);
    const run = await store.loadRun(runId);
    assert.equal(run?.endReason, "gate-failed");
    assert.equal(run?.gate?.repeats, 3);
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
    for (let index = 0; index < 3; index += 1) assert.equal((await runHook(stop(dir, index > 0), options)).exitCode, HOOK_EXIT.block, `attempt ${index + 1}`);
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
