import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, runHook, type HookOptions } from "@notched/adapter-claude-code";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import { createCoreStopGate } from "../src/gate.js";
import { writeEndingReceipt } from "../src/endingReceipt.js";

function project(withChecks = false): string {
  const dir = mkdtempSync(join(tmpdir(), "notched-receipt-every-run-"));
  if (withChecks) {
    writeFileSync(
      join(dir, "notched.config.json"),
      JSON.stringify({
        schemaVersion: "notched.checks/1",
        checks: [{ id: "unit", command: ["node", "-e", "process.exit(0)"], workingDirectory: ".", timeoutMs: 30000 }],
      }),
    );
  }
  return dir;
}
const session = (dir: string) => ({ projectRoot: dir, stopGate: createCoreStopGate() });
const prompt = (dir: string, text = "change a.ts", sessionId = "c") =>
  JSON.stringify({ session_id: sessionId, hook_event_name: "UserPromptSubmit", cwd: dir, prompt: text });
const edit = (dir: string, sessionId = "c") =>
  JSON.stringify({ session_id: sessionId, hook_event_name: "PostToolUse", cwd: dir, tool_name: "Write", tool_input: { file_path: join(dir, "a.ts") } });
const stop = (dir: string, sessionId = "c") => JSON.stringify({ session_id: sessionId, hook_event_name: "Stop", cwd: dir, stop_hook_active: false });
const end = (dir: string, sessionId = "c") => JSON.stringify({ session_id: sessionId, hook_event_name: "SessionEnd", cwd: dir });
const endings: HookOptions["onRunEnding"] = async (run, reason, context) => {
  if (reason === "session-ended") return writeEndingReceipt({ ...context, run, reason: "session-ended" });
  if (reason === "superseded") return writeEndingReceipt({ ...context, run, reason: "superseded" });
  if (reason === "stopped" && run.setup?.gate === false) return writeEndingReceipt({ ...context, run, reason: "no-gate-step" });
  return undefined;
};

async function receiptOf(dir: string, runId: string): Promise<{ run: any; envelope: any }> {
  const store = new RunStore(join(dir, ".notched", "claude-code"));
  const run = await store.loadRun(runId);
  assert.ok(run?.gate?.receiptPath, `run ${runId} has no receipt path`);
  const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
  assertStoredReceipt(envelope);
  return { run, envelope };
}

test("nothing changed: a not-checked receipt with reason no-change, never PASS", async () => {
  const dir = project(true);
  try {
    const options = { ...session(dir) };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
    const { run, envelope } = await receiptOf(dir, runId);
    assert.equal(envelope.receipt.schemaVersion, "2.0");
    assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "no-change" });
    assert.equal(envelope.receipt.gate.verdict, "UNKNOWN");
    assert.equal(run?.gate?.lastVerdict, "SKIPPED");
    assert.match(envelope.receipt.gate.summary, /Not checked: nothing changed/);
    assert.equal(existsSync(join(dir, run!.gate!.receiptPath!)), true);
    assert.match(run!.gate!.receiptPath!, new RegExp(`${runId}\\.not-checked\\.receipt\\.json$`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no checks configured: a not-checked receipt with reason no-checks", async () => {
  const dir = project(false);
  try {
    const options = { ...session(dir) };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    await runHook(edit(dir), options);
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
    const { envelope } = await receiptOf(dir, runId);
    assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "no-checks" });
    assert.equal(envelope.receipt.gate.verdict, "UNKNOWN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an edition without a gate step: a not-checked receipt with reason no-gate-step", async () => {
  const dir = project(true);
  try {
    const options = {
      ...session(dir),
      setupRun: async () => ({ plan: false, supervise: false, gate: false, requirements: "required" as const }),
      onRunEnding: endings,
    };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    await runHook(stop(dir), options);
    const { envelope } = await receiptOf(dir, runId);
    assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "no-gate-step" });
    assert.equal(envelope.receipt.gate.verdict, "UNKNOWN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session ending without a stop: a not-checked receipt with reason session-ended", async () => {
  const dir = project(true);
  try {
    const options = { ...session(dir), onRunEnding: endings };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    await runHook(end(dir), options);
    const { envelope } = await receiptOf(dir, runId);
    assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "session-ended" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a new prompt superseding a run: a not-checked receipt with reason superseded", async () => {
  const dir = project(true);
  try {
    const options = { ...session(dir), onRunEnding: endings };
    const firstId = (await runHook(prompt(dir, "first"), options)).record!.runId!;
    await runHook(prompt(dir, "second"), options);
    const { envelope } = await receiptOf(dir, firstId);
    assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "superseded" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a gated run also records its outcome and stays verifiable", async () => {
  const dir = project(true);
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const options = { ...session(dir) };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    writeFileSync(join(dir, "made-by-bash.txt"), "changed");
    await runHook(stop(dir), options);
    const { envelope } = await receiptOf(dir, runId);
    assert.equal(envelope.receipt.schemaVersion, "2.0");
    assert.deepEqual(envelope.receipt.outcome, { kind: "gated" });
    assert.equal(envelope.receipt.gate.verdict, "PASS");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a receipt write failure is recorded on the run and never breaks the hook", async () => {
  const dir = project(true);
  try {
    // A file where the receipts folder should be makes every receipt write fail.
    mkdirSync(join(dir, ".notched", "claude-code"), { recursive: true });
    writeFileSync(join(dir, ".notched", "claude-code", "receipts"), "not a directory");
    const options = { ...session(dir), onRunEnding: endings };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    const decision = await runHook(end(dir), options);
    assert.equal(decision.exitCode, HOOK_EXIT.proceed);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.endReason, "session-ended");
    assert.match(run?.receiptProblem ?? "", /receipt for this run could not be written/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a background result after a passing stop reopens the run: the next stop writes attempt 2, chained to attempt 1", async () => {
  const dir = project(true);
  try {
    const options = { ...session(dir), onRunEnding: endings };
    const runId = (await runHook(prompt(dir), options)).record!.runId!;
    await runHook(edit(dir), options);
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
    const notice = "<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n</task-notification>";
    assert.equal((await runHook(prompt(dir, notice), options)).record!.runId, runId);
    await runHook(edit(dir), options);
    assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
    const receipts = join(dir, ".notched", "claude-code", "receipts");
    const one = JSON.parse(readFileSync(join(receipts, `${runId}.attempt-1.receipt.json`), "utf8"));
    const two = JSON.parse(readFileSync(join(receipts, `${runId}.attempt-2.receipt.json`), "utf8"));
    assertStoredReceipt(one);
    assertStoredReceipt(two);
    assert.deepEqual([two.receipt.run.id, two.receipt.run.attempt, two.receipt.run.previousReceipt], [runId, 2, one.integrity.digest]);
    const { run } = await receiptOf(dir, runId);
    assert.match(run!.gate!.receiptPath!, /attempt-2\.receipt\.json$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
