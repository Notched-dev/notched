import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, runHook } from "@notched/adapter-claude-code";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import { createCoreStopGate } from "../src/gate.js";
import { initRepo } from "../../../scripts/test-repo.js";

function project(exitCode: number): string {
  const dir = mkdtempSync(join(tmpdir(), "notched-core-gate-"));
  writeFileSync(
    join(dir, "notched.config.json"),
    JSON.stringify({
      schemaVersion: "notched.checks/1",
      checks: [{ id: "unit", command: ["node", "-e", `process.exit(${exitCode})`], workingDirectory: ".", timeoutMs: 30000 }],
    }),
  );
  return dir;
}
const prompt = (dir: string) => JSON.stringify({ session_id: "c", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "change a.ts" });
const edit = (dir: string) => JSON.stringify({ session_id: "c", hook_event_name: "PostToolUse", cwd: dir, tool_name: "Write", tool_input: { file_path: join(dir, "a.ts") } });
const stop = (dir: string) => JSON.stringify({ session_id: "c", hook_event_name: "Stop", cwd: dir, stop_hook_active: false });

test("a failing check blocks the stop, names the check, and writes a verifiable receipt", async () => {
  const dir = project(1);
  try {
    const options = { projectRoot: dir, stopGate: createCoreStopGate() };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    await runHook(edit(dir), options);
    const result = await runHook(stop(dir), options);
    assert.equal(result.exitCode, HOOK_EXIT.block, result.stderr);
    assert.match(result.stderr!, /Notched Gate FAIL/);
    assert.match(result.stderr!, /Check 'unit' \(node -e process\.exit\(1\)\) failed with exit code 1/);

    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
    assert.equal(envelope.receipt.gate.verdict, "FAIL");
    assert.equal(envelope.receipt.profile.id, "claude-code-intercept");
    assert.deepEqual([envelope.receipt.run.id, envelope.receipt.run.attempt], [runId, 1]);

    // A second failing stop in the same run must re-run the checks, not collide with attempt 1's evidence.
    await runHook(edit(dir), options);
    const second = await runHook(stop(dir), options);
    assert.equal(second.exitCode, HOOK_EXIT.block, second.stderr);
    assert.match(second.stderr!, /Notched Gate FAIL: this task is not done yet \(block 2 of 3\)/);
    assert.doesNotMatch(second.stderr!, /EEXIST|gate itself failed/);
    assertStoredReceipt(envelope);
    const observed = envelope.receipt.evidence.filter((item: any) => item.provenance?.kind === "notched-observed");
    assert.equal(observed.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("passing checks let Claude stop and end the run with a PASS receipt", async () => {
  const dir = project(0);
  try {
    const options = { projectRoot: dir, stopGate: createCoreStopGate() };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    await runHook(edit(dir), options);
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.endReason, "stopped");
    assert.equal(run?.gate?.lastVerdict, "PASS");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in a git repository, a change made outside file tools (as Bash would) still triggers the checks", async () => {
  const dir = project(1);
  try {
    initRepo(dir);
    const options = { projectRoot: dir, stopGate: createCoreStopGate() };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    const store = new RunStore(join(dir, ".notched", "claude-code"));
    assert.match((await store.loadRun(runId))!.treeAtStart!, /^git-tree:[0-9a-f]{40,64}$/);
    writeFileSync(join(dir, "made-by-bash.txt"), "changed without a file tool");
    const result = await runHook(stop(dir), options);
    assert.equal(result.exitCode, HOOK_EXIT.block, "the failing check must run");
    assert.match(result.stderr!, /Check 'unit'/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("in a git repository, an unchanged working tree skips the checks", async () => {
  const dir = project(1);
  try {
    initRepo(dir);
    const options = { projectRoot: dir, stopGate: createCoreStopGate() };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.gate?.lastVerdict, "SKIPPED");
    assert.match(run!.gate!.reasons[0]!, /working tree did not change/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runs that edited no files skip the checks", async () => {
  const dir = project(1);
  try {
    const options = { projectRoot: dir, stopGate: createCoreStopGate() };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.gate?.lastVerdict, "SKIPPED");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a stop on a working tree identical to an earlier pass reuses that PASS, says so in the receipt, and a changed tree runs again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-gate-reuse-"));
  const counter = join(mkdtempSync(join(tmpdir(), "notched-gate-count-")), "count.txt");
  writeFileSync(counter, "");
  try {
    writeFileSync(join(dir, "notched.config.json"), JSON.stringify({
      schemaVersion: "notched.checks/1",
      checks: [{ id: "unit", command: ["node", "-e", `require("fs").appendFileSync(${JSON.stringify(counter)}, "x")`], workingDirectory: ".", timeoutMs: 30000 }],
    }));
    writeFileSync(join(dir, ".gitignore"), ".notched/\n");
    initRepo(dir);
    const options = { projectRoot: dir, stopGate: createCoreStopGate({ gateEveryStop: true }) };
    const store = new RunStore(join(dir, ".notched", "claude-code"));
    const session = (id: string, event: string, extra: Record<string, unknown> = {}) => JSON.stringify({ session_id: id, hook_event_name: event, cwd: dir, ...extra });

    await runHook(session("a", "UserPromptSubmit", { prompt: "change a.ts" }), options);
    writeFileSync(join(dir, "a.ts"), "one");
    assert.equal((await runHook(session("a", "Stop", { stop_hook_active: false }), options)).exitCode, HOOK_EXIT.proceed);
    assert.equal(readFileSync(counter, "utf8"), "x");

    const second = (await runHook(session("b", "UserPromptSubmit", { prompt: "check again" }), options)).record!.runId!;
    assert.equal((await runHook(session("b", "Stop", { stop_hook_active: false }), options)).exitCode, HOOK_EXIT.proceed);
    assert.equal(readFileSync(counter, "utf8"), "x", "same tree: the check did not run again");
    const run = await store.loadRun(second);
    const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
    assertStoredReceipt(envelope);
    assert.equal(envelope.receipt.gate.verdict, "PASS");
    assert.match(envelope.receipt.verification[0].summary, /^Notched did not run check 'unit' again: it passed in run .+ on this identical working tree \(git-tree:[0-9a-f]+\)/);
    assert.ok(limitationTexts(envelope).some((line) => /^Not run again: 'unit'\. It passed earlier on a byte-identical working tree/.test(line)));
    const observed = envelope.receipt.evidence.find((item: any) => item.provenance?.kind === "notched-observed");
    assert.equal(observed.provenance.durationMs, 0);
    assert.doesNotMatch(observed.ref, new RegExp(second), "the evidence is the earlier run's log");

    await runHook(session("c", "UserPromptSubmit", { prompt: "change it" }), options);
    writeFileSync(join(dir, "a.ts"), "two");
    await runHook(session("c", "Stop", { stop_hook_active: false }), options);
    assert.equal(readFileSync(counter, "utf8"), "xx", "a changed tree runs the check");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the gate names the checks that passed, and marks changed code without any check as nothing to check", async () => {
  for (const checks of [true, false]) {
    const dir = project(0);
    try {
      if (!checks) rmSync(join(dir, "notched.config.json"));
      writeFileSync(join(dir, "a.ts"), "export const a = 2;\n");
      const options = { projectRoot: dir, stopGate: createCoreStopGate() };
      await runHook(prompt(dir), options);
      await runHook(edit(dir), options);
      const said = JSON.parse((await runHook(stop(dir), options)).stdout!).systemMessage as string;
      assert.match(said, checks ? /^Notched: checks passed \(node -e process\.exit\(0\)\)\.$/ : /^Notched: nothing was checked\./);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
