import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, runHook, type HookOptions, type SuperviseContext } from "@notched/adapter-claude-code";
import { projectProfileFileText, PROJECT_PROFILE_FILE } from "@notched/profiles";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import { createCoreStopGate } from "../src/gate.js";
import { createProfileSetup } from "../src/setup.js";
import type { SupervisorFindingStatus, SupervisorInput, SupervisorResult } from "@notched/supervisor";
import { mkdirSync } from "node:fs";
import { REPORT_SCHEMA } from "@notched/adapter-claude-code";

/** A Supervisor result rating each PASS claim with `rate`, as the real one would. */
function reviewResult(input: SupervisorInput, rate: (requirementId: string) => SupervisorFindingStatus, status: SupervisorResult["status"] = "OK"): SupervisorResult {
  const claims = new Map(input.claims.map((claim) => [claim.requirementId, claim]));
  return {
    status,
    findings:
      status !== "OK"
        ? []
        : input.requirements.map((item) => {
            const claim = claims.get(item.id);
            if (!claim) return { requirementId: item.id, claimStatus: null, status: "UNVERIFIED" as const, reason: "No claim.", evidenceRefs: [] };
            if (claim.status !== "PASS") return { requirementId: item.id, claimStatus: claim.status, status: "NOT_REVIEWED" as const, reason: "Not claimed.", evidenceRefs: [] };
            return { requirementId: item.id, claimStatus: "PASS" as const, status: rate(item.id), reason: `rated ${rate(item.id)}.`, evidenceRefs: ["check:unit"] };
          }),
    calls: status === "OK" ? [{ attempt: 1, providerId: "openrouter", configuredModelId: "vendor/review", answeredModelId: "vendor/review-0501", inputTokens: 10, outputTokens: 5, costUsd: 0.0001, durationMs: 1 }] : [],
    totals: { inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 0.0001, durationMs: 1 },
    evidenceTruncated: false,
    reasons: status === "OK" ? [] : ["Missing OpenRouter provider key; Supervisor did not review PASS claims."],
  };
}

function reportAllPass(dir: string, runId: string): void {
  mkdirSync(join(dir, ".notched", "claude-code", "reports"), { recursive: true });
  writeFileSync(
    join(dir, ".notched", "claude-code", "reports", `${runId}.json`),
    JSON.stringify({ schema: REPORT_SCHEMA, runId, results: REQUIREMENTS.map((item) => ({ requirementId: item.id, status: "PASS", summary: "Done and tested." })) }),
  );
}

const REQUIREMENTS = [{ id: "req-a", description: "Do A." }, { id: "req-b", description: "Do B." }];
const prompt = (dir: string) => JSON.stringify({ session_id: "p", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "change a.ts" });
const pre = (dir: string) => JSON.stringify({ session_id: "p", hook_event_name: "PreToolUse", cwd: dir, tool_name: "Write", tool_input: { file_path: join(dir, "a.ts"), content: "x" } });
const post = (dir: string) => JSON.stringify({ session_id: "p", hook_event_name: "PostToolUse", cwd: dir, tool_name: "Write", tool_input: { file_path: join(dir, "a.ts"), content: "x" } });
const stop = (dir: string) => JSON.stringify({ session_id: "p", hook_event_name: "Stop", cwd: dir, stop_hook_active: false });

interface Harness {
  dir: string;
  options: HookOptions;
  planned: number;
  supervised: SuperviseContext[];
  store: RunStore;
  /** What the fake Supervisor final review returns, and what it was given. */
  review: (input: SupervisorInput) => SupervisorResult;
  reviewed: SupervisorInput[];
}

async function withProfile(intensityId: string | "broken" | undefined, checkExit: number, fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-profile-run-"));
  const libraryDir = mkdtempSync(join(tmpdir(), "notched-profile-lib-"));
  try {
    writeFileSync(join(dir, "notched.config.json"), JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "-e", `process.exit(${checkExit})`], workingDirectory: ".", timeoutMs: 30000 }] }));
    writeFileSync(join(dir, "notched.council.json"), "{}");
    writeFileSync(join(dir, "notched.supervisor.json"), "{}");
    if (intensityId === "broken") writeFileSync(join(dir, PROJECT_PROFILE_FILE), "{");
    else if (intensityId) writeFileSync(join(dir, PROJECT_PROFILE_FILE), projectProfileFileText({ profileId: "core", version: "1.0", intensityId }));
    const harness: Harness = { dir, planned: 0, supervised: [], store: new RunStore(join(dir, ".notched", "claude-code")), options: {}, reviewed: [], review: (input) => reviewResult(input, () => "SUPPORTED") };
    harness.options = {
      projectRoot: dir,
      trackWorkingTree: false,
      setupRun: createProfileSetup({ library: { libraryDir } }),
      planRun: async () => {
        harness.planned += 1;
        return { requirements: REQUIREMENTS };
      },
      supervise: async (context) => {
        harness.supervised.push(context);
        return { action: "allow" };
      },
      stopGate: createCoreStopGate({
        library: { libraryDir },
        review: async (input) => {
          harness.reviewed.push(input);
          return harness.review(input);
        },
      }),
    };
    await fn(harness);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(libraryDir, { recursive: true, force: true });
  }
}

test("Standard: Council's to-dos guide, Supervisor watches, passing checks finish the run, and the receipt names the Profile", () =>
  withProfile("standard", 0, async (h) => {
    const started = await runHook(prompt(h.dir), h.options);
    const runId = started.record!.runId!;
    assert.match(started.stdout!, /follows Notched Core · General · Standard \(notched\/core-general-standard, version 1\.0/);
    assert.match(started.stdout!, /To-dos for this run \(guidance/);
    assert.doesNotMatch(started.stdout!, /UNKNOWN is not success/);
    assert.equal(h.planned, 1);
    await runHook(pre(h.dir), h.options);
    await runHook(post(h.dir), h.options);
    assert.equal(h.supervised.length, 2);

    // No requirement report at all: advisory to-dos do not block.
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.proceed, result.stderr);
    const run = await h.store.loadRun(runId);
    assert.equal(run?.gate?.lastVerdict, "PASS");
    assert.ok(run?.gate?.reasons.some((reason) => /2 to-dos were planned as guidance .* the agent wrote no report on them/.test(reason)));
    const envelope = JSON.parse(readFileSync(join(h.dir, run!.gate!.receiptPath!), "utf8"));
    assert.deepEqual(
      { id: envelope.receipt.profile.id, version: envelope.receipt.profile.version, intensityId: envelope.receipt.profile.intensityId },
      { id: "core", version: "1.0", intensityId: "standard" },
    );
    assert.equal(envelope.receipt.profile.packageHash, run!.setup!.profile!.packageHash);
    assert.deepEqual(envelope.receipt.requirements, []);
    // The to-dos' own line says what they were; "no Task Requirements" next to it read as a contradiction.
    assert.deepEqual(envelope.receipt.limitations.map((item: { code: string }) => item.code).filter((code: string) => code === "advisory-todos" || code === "no-task-requirements"), ["advisory-todos"]);
    assertStoredReceipt(envelope);
  }));

test("Standard still blocks on a check Notched saw fail", () =>
  withProfile("standard", 1, async (h) => {
    await runHook(prompt(h.dir), h.options);
    await runHook(post(h.dir), h.options);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Check 'unit' .* failed with exit code 1/);
    assert.doesNotMatch(result.stderr!, /Requirement 'req-a'/);
  }));

test("Strict holds the agent to every planned requirement", () =>
  withProfile("strict", 0, async (h) => {
    const started = await runHook(prompt(h.dir), h.options);
    assert.match(started.stdout!, /Task Requirements for this run:/);
    await runHook(post(h.dir), h.options);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate UNKNOWN/);
    assert.match(result.stderr!, /Requirement 'req-a' is UNKNOWN/);
  }));

test("Light runs no Council and no Supervisor, only the checks", () =>
  withProfile("light", 0, async (h) => {
    const started = await runHook(prompt(h.dir), h.options);
    assert.match(started.stdout!, /no Council planning; no live supervision; the Stop gate runs the project's checks/);
    await runHook(pre(h.dir), h.options);
    await runHook(post(h.dir), h.options);
    assert.equal(h.planned, 0);
    assert.equal(h.supervised.length, 0);
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.proceed);
  }));

test("a broken notched.profile.json is reported, and the run falls back to the checks only", () =>
  withProfile("broken", 0, async (h) => {
    const started = await runHook(prompt(h.dir), h.options);
    assert.match(started.stdout!, /The project's Notched setup could not be used: The Profile choice in the project's notched\.profile\.json is invalid/);
    assert.match(started.stdout!, /This run uses the fallback instead: no Council planning; no live supervision/);
    assert.equal(h.planned, 0);
    const run = await h.store.loadRun(started.record!.runId!);
    assert.match(run!.setupProblem!, /notched\.profile\.json is invalid/);
    assert.equal(run?.setup?.profile, undefined);
  }));

test("without a Profile choice, the options this hook process was given decide, as before", () =>
  withProfile(undefined, 0, async (h) => {
    const started = await runHook(prompt(h.dir), h.options);
    assert.match(started.stdout!, /Task Requirements for this run:/);
    assert.equal(h.planned, 1);
    const run = await h.store.loadRun(started.record!.runId!);
    assert.equal(run?.setup, undefined);
  }));

test("Strict: Supervisor's final review passes supported claims and sees Notched's own check results", () =>
  withProfile("strict", 0, async (h) => {
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    await runHook(post(h.dir), h.options);
    // A failed command is evidence too: the reviewer sees it, marked as failed.
    await runHook(JSON.stringify({ session_id: "p", cwd: h.dir, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm test" } }), h.options);
    reportAllPass(h.dir, runId);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.proceed, result.stderr);
    assert.deepEqual(h.reviewed[0]!.evidence.checks.map((check) => `${check.id}:${check.status}`), ["unit:PASS"]);
    assert.deepEqual(h.reviewed[0]!.evidence.toolEvents.map((event) => `${event.tool}${event.command ? ` ${event.command}` : ""}`), ["Write", "Bash npm test (failed)"]);
    const run = await h.store.loadRun(runId);
    const envelope = JSON.parse(readFileSync(join(h.dir, run!.gate!.receiptPath!), "utf8"));
    const evaluators = Object.fromEntries(envelope.receipt.evaluators.map((item: any) => [item.id, `${item.result.status}:${item.result.required}`]));
    assert.deepEqual(evaluators, { "supervisor-contradictions": "PASS:true", "supervisor-verification": "PASS:true" });
    assert.ok(limitationTexts(envelope).some((item: string) => /model judgment/.test(item)));
    const recordRef = envelope.receipt.evaluators[0].result.evidenceRefs[0];
    const record = JSON.parse(readFileSync(join(h.dir, recordRef), "utf8"));
    assert.equal(record.schema, "notched.claude-code.final-review/1");
    assert.equal(record.findings.length, 2);
    assert.equal(JSON.stringify(record).includes("Done and tested."), false, "the record keeps findings, not claim text");
    // The review's model call is in the receipt: the model that answered, its tokens, and the user's own key paid.
    const reviewStep = envelope.receipt.steps.find((step: any) => step.id === "final-review");
    assert.deepEqual({ kind: reviewStep.kind, executor: reviewStep.executor, status: reviewStep.status }, { kind: "claims-review", executor: "local", status: "PASS" });
    assert.deepEqual(reviewStep.calls, [{ provider: "openrouter", model: "vendor/review-0501", inputTokens: 10, outputTokens: 5, durationMs: 1, billing: { kind: "own-key", costUsd: 0.0001 } }]);
    assert.equal(envelope.receipt.mode, "local");
    assertStoredReceipt(envelope);
  }));

test("Strict: a PASS claim the evidence contradicts blocks the stop as FAIL", () =>
  withProfile("strict", 0, async (h) => {
    h.review = (input) => reviewResult(input, (id) => (id === "req-a" ? "CONTRADICTED" : "SUPPORTED"));
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    await runHook(post(h.dir), h.options);
    reportAllPass(h.dir, runId);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate FAIL/);
    assert.match(result.stderr!, /Supervisor: your PASS claim for 'req-a' is contradicted by the evidence/);
    assert.doesNotMatch(result.stderr!, /'req-b' is contradicted/);
  }));

test("Strict: a PASS claim the evidence does not support blocks the stop as UNKNOWN", () =>
  withProfile("strict", 0, async (h) => {
    h.review = (input) => reviewResult(input, (id) => (id === "req-b" ? "UNVERIFIED" : "SUPPORTED"));
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    await runHook(post(h.dir), h.options);
    reportAllPass(h.dir, runId);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Gate UNKNOWN/);
    assert.match(result.stderr!, /Supervisor: your PASS claim for 'req-b' is not supported by the evidence/);
  }));

test("Strict: when the review cannot run, the stop is not accepted and the reason is plain", () =>
  withProfile("strict", 0, async (h) => {
    h.review = (input) => reviewResult(input, () => "SUPPORTED", "SKIPPED");
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    await runHook(post(h.dir), h.options);
    reportAllPass(h.dir, runId);
    const result = await runHook(stop(h.dir), h.options);
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Supervisor's final review did not run \(SKIPPED\): Missing OpenRouter provider key/);
  }));

test("Standard never calls the final review", () =>
  withProfile("standard", 0, async (h) => {
    const runId = (await runHook(prompt(h.dir), h.options)).record!.runId!;
    await runHook(post(h.dir), h.options);
    reportAllPass(h.dir, runId);
    assert.equal((await runHook(stop(h.dir), h.options)).exitCode, HOOK_EXIT.proceed);
    assert.equal(h.reviewed.length, 0);
  }));
