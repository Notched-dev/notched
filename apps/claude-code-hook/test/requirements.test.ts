import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, REPORT_SCHEMA, RunStore, runHook, type HookOptions } from "@notched/adapter-claude-code";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import { createCoreStopGate } from "../src/gate.js";

const REQUIREMENTS = [
  { id: "req-login-form", description: "The login form validates the email address." },
  { id: "req-tests", description: "A test covers invalid email input." },
];

function project(checkExit: number | undefined): string {
  const dir = mkdtempSync(join(tmpdir(), "notched-req-"));
  if (checkExit !== undefined) {
    writeFileSync(
      join(dir, "notched.config.json"),
      JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "-e", `process.exit(${checkExit})`], workingDirectory: ".", timeoutMs: 30000 }] }),
    );
  }
  return dir;
}
const options = (dir: string, planRun: HookOptions["planRun"] = async () => ({ requirements: REQUIREMENTS })): HookOptions => ({
  projectRoot: dir,
  stopGate: createCoreStopGate(),
  planRun,
});
const prompt = (dir: string) => JSON.stringify({ session_id: "r", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "add email validation" });
const stop = (dir: string) => JSON.stringify({ session_id: "r", hook_event_name: "Stop", cwd: dir, stop_hook_active: false });
function writeReport(dir: string, runId: string, results: object[], extra: object = {}): void {
  mkdirSync(join(dir, ".notched", "claude-code", "reports"), { recursive: true });
  writeFileSync(join(dir, ".notched", "claude-code", "reports", `${runId}.json`), JSON.stringify({ schema: REPORT_SCHEMA, runId, results, ...extra }));
}
async function withProject(checkExit: number | undefined, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = project(checkExit);
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the prompt context lists the requirements and where to report", () =>
  withProject(0, async (dir) => {
    const started = await runHook(prompt(dir), options(dir));
    const runId = started.record!.runId!;
    assert.match(started.stdout!, /\[Notched\] - req-login-form: The login form validates the email address\./);
    assert.match(started.stdout!, new RegExp(`\\.notched/claude-code/reports/${runId}\\.json`));
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.deepEqual(run?.requirements?.map((item) => item.id), ["req-login-form", "req-tests"]);
  }));

test("without a report, every requirement is UNKNOWN and the stop is blocked", () =>
  withProject(0, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    const result = await runHook(stop(dir), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate UNKNOWN/);
    assert.match(result.stderr!, /Requirement 'req-login-form' is UNKNOWN/);
    assert.match(result.stderr!, new RegExp(`No requirement report found at \\.notched/claude-code/reports/${runId}\\.json`));
  }));

test("a complete PASS report plus passing checks lets Claude stop, recorded as agent-reported", () =>
  withProject(0, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    writeReport(dir, runId, REQUIREMENTS.map((item) => ({ requirementId: item.id, status: "PASS", summary: `Done: ${item.id}.` })));
    assert.equal((await runHook(stop(dir), options(dir))).exitCode, HOOK_EXIT.proceed);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.gate?.lastVerdict, "PASS");
    const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
    assertStoredReceipt(envelope);
    assert.deepEqual(envelope.receipt.requirements.map((item: any) => [item.id, item.status]), [["req-login-form", "PASS"], ["req-tests", "PASS"]]);
    const reportEvidence = envelope.receipt.evidence.find((item: any) => item.ref === `agent-report:${runId}`);
    assert.equal(reportEvidence.provenance.kind, "caller-reported");
    assert.ok(limitationTexts(envelope).some((line: string) => /self-reported by the builder/.test(line)));
  }));

test("an admitted FAIL, a failing check, or a rejected report each block the stop", async () => {
  await withProject(0, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    writeReport(dir, runId, [
      { requirementId: "req-login-form", status: "PASS", summary: "Done." },
      { requirementId: "req-tests", status: "FAIL", summary: "No test written yet." },
    ]);
    const result = await runHook(stop(dir), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Requirement 'req-tests' is FAIL: No test written yet\./);
  });
  await withProject(1, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    writeReport(dir, runId, REQUIREMENTS.map((item) => ({ requirementId: item.id, status: "PASS", summary: "Claimed done." })));
    const result = await runHook(stop(dir), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.block, "a self-reported PASS cannot outvote a failing check");
    assert.match(result.stderr!, /Check 'unit'/);
  });
  await withProject(0, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    writeReport(dir, runId, [{ requirementId: "req-invented", status: "PASS", summary: "x" }], { note: "extra" });
    const result = await runHook(stop(dir), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /was rejected: .*Unknown report field 'note'.*not one of this run's requirements/);
  });
});

test("requirements are gated even without notched.config.json, and planning failures are stated", async () => {
  await withProject(undefined, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    writeReport(dir, runId, REQUIREMENTS.map((item) => ({ requirementId: item.id, status: "PASS", summary: "Done." })));
    assert.equal((await runHook(stop(dir), options(dir))).exitCode, HOOK_EXIT.proceed);
  });
  await withProject(0, async (dir) => {
    const failing = options(dir, async () => { throw new Error("Council budget exceeded"); });
    const started = await runHook(prompt(dir), failing);
    assert.equal(started.exitCode, HOOK_EXIT.proceed);
    assert.match(started.stdout!, /Requirement planning failed: Council budget exceeded\. This run has no Task Requirements/);
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(started.record!.runId!);
    assert.match(run!.planProblem!, /Council budget exceeded/);
  });
});

test("OUT_OF_SCOPE is a visible, unverified waiver; waiving every requirement is not accepted", async () => {
  await withProject(0, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    writeReport(dir, runId, [
      { requirementId: "req-login-form", status: "PASS", summary: "Done and tested." },
      { requirementId: "req-tests", status: "OUT_OF_SCOPE", summary: "Needs a test framework this project does not have yet." },
    ]);
    const result = await runHook(stop(dir), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.proceed, "one waiver with a reason does not block");
    const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
    assert.equal(run?.gate?.lastVerdict, "PASS");
    assert.ok(run?.gate?.reasons.some((line) => /'req-tests' was waived by the builder as out of scope \(caller-reported, not verified\): Needs a test framework/.test(line)));
    const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
    assert.deepEqual(envelope.receipt.requirements.map((item: any) => item.id), ["req-login-form"]);
    assert.ok(limitationTexts(envelope).some((line: string) => /'req-tests' was waived by the builder as out of scope/.test(line)));
  });
  await withProject(0, async (dir) => {
    const runId = (await runHook(prompt(dir), options(dir))).record!.runId!;
    writeReport(dir, runId, REQUIREMENTS.map((item) => ({ requirementId: item.id, status: "OUT_OF_SCOPE", summary: "Not doing it." })));
    const result = await runHook(stop(dir), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate UNKNOWN/);
    assert.match(result.stderr!, /Every requirement was reported OUT_OF_SCOPE\. Waiving all of them is not accepted/);
  });
});
