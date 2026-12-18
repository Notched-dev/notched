import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { EVENT_SCHEMA, RUN_SCHEMA, workingTreeFingerprint, type HookEventRecord, type InterceptedRun, type StopGateContext, type StopGateOutcome } from "@notched/adapter-claude-code";
import { listLibrary, validateProfilePackageV2 } from "@notched/profiles";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import type { EvaluatorJudge, EvaluatorJudgment } from "../src/evaluator.js";
import { createCoreStopGate } from "../src/gate.js";

/**
 * Drives createCoreStopGate directly (no hook process) with a v2 edition, so each stop-flow path (required checks,
 * guards, evaluator `blocks`, `when` conditions, attempt numbering) can be set up exactly.
 */

type Verdict = EvaluatorJudgment["verdict"] | "THROW";

interface Harness {
  dir: string;
  stateDir: string;
  run: InterceptedRun;
  /** Prompt text of each evaluator the judge was asked about, in order. */
  judged: string[];
  /** The judge's answer by prompt text; default PASS. */
  answers: Map<string, Verdict>;
  put(file: string, content: string): void;
  fingerprint(): Promise<string>;
  stop(attempt: number, workingTree: StopGateContext["workingTree"], events?: HookEventRecord[]): Promise<StopGateOutcome>;
  receipt(outcome: StopGateOutcome): any;
}

function flowPackage(id: string, stop: unknown[], blocks: Record<string, unknown>, prompts: Record<string, string> = {}, onPrompt: string[] = []) {
  return {
    schemaVersion: "notched.profile/2",
    id,
    version: "1.0",
    displayName: id,
    metadata: { publisherId: "candidate", summary: "Candidate: gate edge tests." },
    prompts: Object.fromEntries(Object.entries(prompts).map(([key, text]) => [key, { text }])),
    blocks: { ...blocks, gate: { type: "gate" } },
    editions: [{ id: "standard", label: "Standard", onPrompt, onTool: [], onStop: [...stop, "gate"] }],
    defaultEditionId: "standard",
  };
}

async function withGate(pkg: ReturnType<typeof flowPackage>, options: { checkExit?: number; hashOverride?: string }, fn: (h: Harness) => Promise<void>): Promise<void> {
  assert.deepEqual(validateProfilePackageV2(pkg).errors, [], "the test package is valid");
  const dir = mkdtempSync(join(tmpdir(), "notched-edge-gate-"));
  const libraryDir = mkdtempSync(join(tmpdir(), "notched-edge-gate-lib-"));
  const builtInDir = mkdtempSync(join(tmpdir(), "notched-edge-gate-builtin-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true, stdio: "ignore" });
    const put = (file: string, content: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    };
    put("notched.config.json", JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "-e", `process.exit(${options.checkExit ?? 0})`], workingDirectory: ".", timeoutMs: 30000 }] }));
    put("notched.supervisor.json", JSON.stringify({ schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "test/model", budgets: { maxTotalTokens: 1000, maxCostUsd: 0.01, maxTimeMs: 1000, maxOutputTokens: 100 }, maxDiffChars: 1000 }));
    put("src/a.ts", "export const a = 1;\n");
    put("docs/readme.md", "docs\n");
    writeFileSync(join(libraryDir, `${pkg.id}-1.0.json`), JSON.stringify(pkg));
    const library = { libraryDir, builtInDir };
    const entry = (await listLibrary(library)).v2Entries.find((item) => item.profileId === pkg.id);
    assert.ok(entry, "the package is listed");
    const stateDir = join(dir, ".notched", "claude-code");
    const run: InterceptedRun = {
      schema: RUN_SCHEMA,
      runId: "run-gate-edge",
      flowId: "flow-gate-edge",
      sessionId: "s",
      status: "active",
      startedAt: "2026-01-01T00:00:00.000Z",
      prompt: { sha256: "b".repeat(64), length: 3 },
      setup: { plan: false, supervise: false, gate: true, requirements: "required", flow: "notched.profile/2", profile: { profileId: pkg.id, version: "1.0", intensityId: "standard", packageHash: options.hashOverride ?? entry!.packageHash } },
    };
    const judged: string[] = [];
    const answers = new Map<string, Verdict>();
    const judge: EvaluatorJudge = async ({ prompt }) => {
      judged.push(prompt);
      const verdict = answers.get(prompt) ?? "PASS";
      if (verdict === "THROW") throw new Error("provider unreachable");
      return { verdict, reason: `judged ${verdict}.`, model: "test/model" };
    };
    const gate = createCoreStopGate({ library, judge, now: () => new Date("2026-01-01T00:10:00.000Z") });
    await fn({
      dir,
      stateDir,
      run,
      judged,
      answers,
      put,
      fingerprint: async () => {
        const value = await workingTreeFingerprint(dir, stateDir);
        assert.ok(value, "git must fingerprint the scratch project");
        return value;
      },
      stop: (attempt, workingTree, events = []) => gate({ run, projectRoot: dir, stateDir, events, stopHookActive: attempt > 1, attempt, workingTree }),
      receipt: (outcome) => {
        assert.ok(outcome.receiptPath, `a receipt path: ${outcome.reasons.join(" | ")}`);
        const envelope = JSON.parse(readFileSync(join(dir, outcome.receiptPath!), "utf8"));
        assertStoredReceipt(envelope);
        return envelope;
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(libraryDir, { recursive: true, force: true });
    rmSync(builtInDir, { recursive: true, force: true });
  }
}

/** A fingerprint pair with one change in src/, so the gate runs. */
async function changed(h: Harness): Promise<StopGateContext["workingTree"]> {
  const atStart = await h.fingerprint();
  h.put("src/a.ts", "export const a = 2;\n");
  return { atStart, atStop: await h.fingerprint() };
}

const evaluatorFor = (h: Harness, envelope: any, id: string) => envelope.receipt.evaluators.find((item: any) => item.id === id);

// ------------------------------------------------------------------ package integrity

test("gate: a package whose hash no longer matches is UNKNOWN with the reason, and nothing runs", async () => {
  const pkg = flowPackage("edge-hash", ["checks", "judge"], { checks: { type: "checks" }, judge: { type: "evaluator", prompt: "judge", model: "fast", settings: { blocks: "never" } } }, { judge: "Judge it." });
  await withGate(pkg, { hashOverride: `sha256:${"0".repeat(64)}` }, async (h) => {
    const outcome = await h.stop(1, await changed(h));
    assert.equal(outcome.verdict, "UNKNOWN");
    assert.match(outcome.reasons.join("\n"), /edge-hash@1\.0 .* is no longer in the library with the same contents/);
    assert.equal(outcome.receiptPath, undefined);
    assert.deepEqual(h.judged, []);
  });
});

// ------------------------------------------------------------------ required checks

test("gate: a required check the project does not have is UNKNOWN (never PASS) even when every project check passed", async () => {
  const pkg = flowPackage(
    "edge-required-missing",
    ["checks", { block: "afterpass", when: "checks.passed" }],
    { checks: { type: "checks", settings: { required: ["unit", "lint"] } }, afterpass: { type: "evaluator", prompt: "afterpass", model: "fast", settings: { blocks: "never" } } },
    { afterpass: "Runs only after passing checks." },
  );
  await withGate(pkg, {}, async (h) => {
    const outcome = await h.stop(1, await changed(h));
    assert.equal(outcome.verdict, "UNKNOWN");
    assert.match(outcome.reasons.join("\n"), /requires the check\(s\) lint, so the work could not be checked as this Profile asks: no check here runs lint \(the project's checks: 'unit'\); add one with the id 'lint'/);
    assert.doesNotMatch(outcome.reasons.join("\n"), /requires the check\(s\) unit/);
    const envelope = h.receipt(outcome);
    assert.equal(envelope.receipt.gate.verdict, "UNKNOWN");
    const required = evaluatorFor(h, envelope, "profile-checks");
    assert.equal(required.result.status, "UNKNOWN");
    assert.equal(required.result.required, true);
    assert.deepEqual(h.judged, [], "a missing required check means the checks did not pass, so checks.passed steps do not run");
    assert.ok(limitationTexts(envelope).some((item: string) => /Stop step 'afterpass' did not run: it runs only when the checks passed/.test(item)));
  });
});

test("gate: a required 'test' is met by the project's only test-running check under another name, and the receipt says so", async () => {
  const pkg = flowPackage("edge-required-role", ["checks"], { checks: { type: "checks", settings: { required: ["test"] } } });
  await withGate(pkg, {}, async (h) => {
    h.put("notched.config.json", JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "test-suite", command: ["node", "-e", "process.exit(0)", "test"], workingDirectory: ".", timeoutMs: 30000 }] }));
    const outcome = await h.stop(1, await changed(h));
    const envelope = h.receipt(outcome);
    const required = evaluatorFor(h, envelope, "profile-checks");
    assert.equal(required.result.status, "PASS");
    assert.match(required.result.summary ?? JSON.stringify(required.result), /test \(the project's 'test-suite'\)/);
    assert.ok(limitationTexts(envelope).some((item: string) => /required check 'test' was matched to the project's 'test-suite', which runs the tests/.test(item)));
  });
});

test("after a missing required check, a step that runs when 'a check failed' runs", async () => {
  const pkg = flowPackage(
    "edge-required-missing-failed",
    ["checks", { block: "afterfail", when: "checks.failed" }],
    { checks: { type: "checks", settings: { required: ["lint"] } }, afterfail: { type: "evaluator", prompt: "afterfail", model: "fast", settings: { blocks: "never" } } },
    { afterfail: "Explain the failing checks." },
  );
  await withGate(pkg, {}, async (h) => {
    await h.stop(1, await changed(h));
    assert.deepEqual(h.judged, ["Explain the failing checks."]);
  });
});

test("gate: a required check that fails is FAIL, names the check, and cites its log", async () => {
  const pkg = flowPackage("edge-required-fail", ["checks"], { checks: { type: "checks", settings: { required: ["unit"] } } });
  await withGate(pkg, { checkExit: 3 }, async (h) => {
    const outcome = await h.stop(1, await changed(h));
    assert.equal(outcome.verdict, "FAIL");
    assert.match(outcome.reasons.join("\n"), /Required check\(s\) did not pass: unit\./);
    const envelope = h.receipt(outcome);
    const required = evaluatorFor(h, envelope, "profile-checks");
    assert.equal(required.result.status, "FAIL");
    assert.ok(required.result.evidenceRefs.length > 0);
    assert.ok(required.result.evidenceRefs.every((ref: string) => envelope.receipt.evidence.some((item: any) => item.ref === ref)));
  });
});

test("gate: an edition that runs no project checks and only non-blocking steps is never a PASS", async () => {
  const pkg = flowPackage("edge-nothing-required", ["judge"], { judge: { type: "evaluator", prompt: "judge", model: "fast", settings: { blocks: "never" } } }, { judge: "Judge it." });
  await withGate(pkg, {}, async (h) => {
    const outcome = await h.stop(1, await changed(h));
    assert.notEqual(outcome.verdict, "PASS", "nothing required was established");
    const envelope = h.receipt(outcome);
    assert.ok(limitationTexts(envelope).some((item: string) => /does not run the project's checks/.test(item)));
  });
});

// ------------------------------------------------------------------ evaluator blocks settings

const BLOCKS_TABLE: Array<{ blocks: "never" | "fail" | "unknown"; judged: Verdict; gate: "PASS" | "FAIL" | "UNKNOWN" }> = [
  { blocks: "never", judged: "FAIL", gate: "PASS" },
  { blocks: "never", judged: "UNKNOWN", gate: "PASS" },
  { blocks: "fail", judged: "FAIL", gate: "FAIL" },
  { blocks: "fail", judged: "THROW", gate: "PASS" },
  { blocks: "unknown", judged: "UNKNOWN", gate: "UNKNOWN" },
  { blocks: "unknown", judged: "THROW", gate: "UNKNOWN" },
  { blocks: "unknown", judged: "FAIL", gate: "FAIL" },
  { blocks: "unknown", judged: "PASS", gate: "PASS" },
];

for (const row of BLOCKS_TABLE) {
  test(`gate: evaluator blocks '${row.blocks}' with a ${row.judged} judgment gives ${row.gate}`, async () => {
    const pkg = flowPackage(`edge-blocks-${row.blocks}`, ["checks", "judge"], { checks: { type: "checks" }, judge: { type: "evaluator", prompt: "judge", model: "fast", settings: { blocks: row.blocks } } }, { judge: "Judge it." });
    await withGate(pkg, {}, async (h) => {
      h.answers.set("Judge it.", row.judged);
      const outcome = await h.stop(1, await changed(h));
      assert.equal(outcome.verdict, row.gate, outcome.reasons.join(" | "));
      const envelope = h.receipt(outcome);
      const result = evaluatorFor(h, envelope, "profile-judge");
      assert.ok(result, "the judgment is recorded either way");
      const status = row.judged === "THROW" ? "UNKNOWN" : row.judged;
      assert.equal(result.result.status, status);
      const blocking = row.blocks === "unknown" || (row.blocks === "fail" && status !== "UNKNOWN");
      assert.equal(result.result.required, blocking);
      if (!blocking && status !== "PASS") {
        assert.ok(limitationTexts(envelope).some((item: string) => /\(does not block in this Profile\)/.test(item)), "a non-blocking finding stays visible");
      }
      if (row.judged === "THROW") assert.match(result.result.summary, /model call failed: provider unreachable/);
      assert.ok(limitationTexts(envelope).some((item: string) => /model judgment over the evidence/.test(item)));
    });
  });
}

// ------------------------------------------------------------------ guards in the gate

test("gate: a guard that cannot compare (no fingerprints) blocks as UNKNOWN when the edition says fail", async () => {
  const pkg = flowPackage("edge-guard-unknown", ["checks", "deps"], { checks: { type: "checks" }, deps: { type: "guard", checks: ["dependencies-unchanged"], settings: { blocks: "fail" } } });
  await withGate(pkg, {}, async (h) => {
    // No fingerprints: the gate runs because a file tool was used.
    const write: HookEventRecord = { schema: EVENT_SCHEMA, receivedAt: "2026-01-01T00:01:00.000Z", sessionId: "s", runId: h.run.runId, event: "PostToolUse", tool: "Write", path: "src/a.ts", decision: "observed" };
    const outcome = await h.stop(1, {}, [write]);
    assert.equal(outcome.verdict, "UNKNOWN", "a guard that could not run is not success");
    assert.match(outcome.reasons.join("\n"), /Guard dependencies-unchanged: .*could not compare/);
  });
});

test("gate: a failing guard with blocks 'never' is recorded but does not hold the stop", async () => {
  const pkg = flowPackage("edge-guard-never", ["checks", "protect"], { checks: { type: "checks" }, protect: { type: "guard", checks: ["files-unchanged(src/**)"], settings: { blocks: "never" } } });
  await withGate(pkg, {}, async (h) => {
    const outcome = await h.stop(1, await changed(h));
    assert.equal(outcome.verdict, "PASS", outcome.reasons.join(" | "));
    const envelope = h.receipt(outcome);
    const guard = envelope.receipt.evaluators.find((item: any) => item.id.startsWith("guard-protect-"));
    assert.equal(guard.result.status, "FAIL");
    assert.equal(guard.result.required, false);
    assert.ok(guard.result.evidenceRefs.length === 1 && existsSync(join(h.dir, guard.result.evidenceRefs[0])), "the guard record exists");
  });
});

test("two guards in one block whose globs differ only in punctuation get distinct ids, and the gate passes", async () => {
  const pkg = flowPackage("edge-guard-collide", ["checks", "protect"], { checks: { type: "checks" }, protect: { type: "guard", checks: ["files-unchanged(src/*.ts)", "files-unchanged(src/**/*.ts)"], settings: { blocks: "fail" } } });
  await withGate(pkg, {}, async (h) => {
    const atStart = await h.fingerprint();
    h.put("docs/readme.md", "changed docs only\n");
    const outcome = await h.stop(1, { atStart, atStop: await h.fingerprint() });
    assert.equal(outcome.verdict, "PASS", outcome.reasons.join(" | "));
    const ids = h.receipt(outcome).receipt.evaluators.map((item: any) => item.id);
    assert.equal(new Set(ids).size, ids.length, "evaluator ids are unique");
  });
});

test("guards in two blocks whose labels make the same id still get distinct ids, and the gate decides", async () => {
  // 'a-no-new' + files-unchanged(x) and 'a' + no-new-files(unchanged-x) both read guard-a-no-new-files-unchanged-x.
  const pkg = flowPackage("edge-guard-collide-blocks", ["checks", "a-no-new", "a"], {
    checks: { type: "checks" },
    "a-no-new": { type: "guard", checks: ["files-unchanged(x)"], settings: { blocks: "fail" } },
    a: { type: "guard", checks: ["no-new-files(unchanged-x)"], settings: { blocks: "fail" } },
  });
  await withGate(pkg, {}, async (h) => {
    const atStart = await h.fingerprint();
    h.put("docs/readme.md", "changed docs only\n");
    const outcome = await h.stop(1, { atStart, atStop: await h.fingerprint() });
    assert.equal(outcome.verdict, "PASS", outcome.reasons.join(" | "));
    const ids = h.receipt(outcome).receipt.evaluators.map((item: any) => item.id);
    assert.equal(new Set(ids).size, ids.length, "evaluator ids are unique across guard blocks");
  });
});

// ------------------------------------------------------------------ when conditions and attempts

test("gate: 'attempt < 2' runs on attempt 1 only; each attempt has its own receipt, run id, and guard record", async () => {
  const pkg = flowPackage(
    "edge-attempts",
    ["checks", "watch", { block: "first", when: "attempt < 2" }],
    { checks: { type: "checks" }, watch: { type: "guard", checks: ["tests-not-removed"], settings: { blocks: "fail" } }, first: { type: "evaluator", prompt: "first", model: "fast", settings: { blocks: "fail" } } },
    { first: "Strict first look." },
  );
  await withGate(pkg, {}, async (h) => {
    h.answers.set("Strict first look.", "FAIL");
    const tree = await changed(h);
    const first = await h.stop(1, tree);
    assert.equal(first.verdict, "FAIL");
    assert.deepEqual(h.judged, ["Strict first look."]);
    const second = await h.stop(2, tree);
    assert.equal(second.verdict, "PASS", second.reasons.join(" | "));
    assert.equal(h.judged.length, 1, "the evaluator did not run on attempt 2");

    assert.equal(first.receiptPath, ".notched/claude-code/receipts/run-gate-edge.attempt-1.receipt.json");
    assert.equal(second.receiptPath, ".notched/claude-code/receipts/run-gate-edge.attempt-2.receipt.json");
    const one = h.receipt(first);
    const two = h.receipt(second);
    assert.deepEqual([one.receipt.run.id, one.receipt.run.attempt], ["run-gate-edge", 1]);
    assert.deepEqual([two.receipt.run.id, two.receipt.run.attempt], ["run-gate-edge", 2]);
    assert.equal(two.receipt.run.previousReceipt, one.integrity.digest, "attempt 2 names attempt 1's receipt");
    assert.equal(one.receipt.gate.verdict, "FAIL", "attempt 1's receipt is untouched by attempt 2");
    assert.ok(limitationTexts(two).some((item: string) => /Stop step 'first' did not run: it runs only when this is attempt 1 or earlier/.test(item)));
    assert.ok(existsSync(join(h.stateDir, "guards", "run-gate-edge.attempt-1.watch.json")));
    assert.ok(existsSync(join(h.stateDir, "guards", "run-gate-edge.attempt-2.watch.json")));
    assert.doesNotMatch(first.repeatKey ?? "", /attempt/, "the stuck guard's key carries no attempt number");
  });
});

test("gate: files.changed, supervisor.flagged, and triage conditions each decide whether their step runs", async () => {
  const pkg = flowPackage(
    "edge-conditions",
    [
      "checks",
      { block: "srcjudge", when: "files.changed(src/**/*.ts)" },
      { block: "docsjudge", when: "files.changed(docs/**/*.txt)" },
      { block: "flagjudge", when: "supervisor.flagged(test-disabled)" },
      { block: "skipjudge", when: "supervisor.flagged(skip-verification)" },
      { block: "triagejudge", when: "triage.changeRequested" },
    ],
    {
      triage: { type: "triage" },
      checks: { type: "checks" },
      srcjudge: { type: "evaluator", prompt: "src", model: "fast", settings: { blocks: "never" } },
      docsjudge: { type: "evaluator", prompt: "docs", model: "fast", settings: { blocks: "never" } },
      flagjudge: { type: "evaluator", prompt: "flag", model: "fast", settings: { blocks: "never" } },
      skipjudge: { type: "evaluator", prompt: "skip", model: "fast", settings: { blocks: "never" } },
      triagejudge: { type: "evaluator", prompt: "triage", model: "fast", settings: { blocks: "never" } },
    },
    { src: "src changed", docs: "docs changed", flag: "flagged test-disabled", skip: "flagged skip-verification", triage: "change requested" },
    ["triage"],
  );
  await withGate(pkg, {}, async (h) => {
    const flaggedEvent: HookEventRecord = { schema: EVENT_SCHEMA, receivedAt: "2026-01-01T00:01:00.000Z", sessionId: "s", runId: h.run.runId, event: "PreToolUse", tool: "Write", decision: "denied", supervisor: { action: "block", rule: "test-disabled" } };
    const tree = await changed(h);

    // No triage record yet: the triage step does not run.
    await h.stop(1, tree, [flaggedEvent]);
    assert.deepEqual(h.judged, ["src changed", "flagged test-disabled"]);

    // A triage record saying no change was requested still does not run it; one saying a change was requested does.
    mkdirSync(join(h.stateDir, "council"), { recursive: true });
    writeFileSync(join(h.stateDir, "council", `${h.run.runId}.json`), JSON.stringify({ status: "OK", triage: { status: "NO_CHANGE_REQUESTED" } }));
    h.judged.length = 0;
    const noChange = await h.stop(2, tree, []);
    assert.deepEqual(h.judged, ["src changed"]);
    // Triage said "no change" but files changed: the receipt says so, so triage accuracy can be measured.
    const triageMiss = /triage judged this prompt as asking for no project change/;
    // Only git saw the change (no file-tool edit): another agent may have made it, so the note does not claim this run did.
    const treeOnly: string[] = limitationTexts(h.receipt(noChange));
    assert.ok(treeOnly.some((item) => /files changed during the run, but not through Claude Code's file tools: .*another agent or process.*cannot tell which/.test(item)), treeOnly.join("\n"));
    assert.ok(!treeOnly.some((item) => /the run changed project files/.test(item)));
    const ownEdit: HookEventRecord = { schema: EVENT_SCHEMA, receivedAt: "2026-01-01T00:02:00.000Z", sessionId: "s", runId: h.run.runId, event: "PostToolUse", tool: "Edit", path: "src/a.ts", decision: "observed" };
    const edited = await h.stop(3, tree, [ownEdit]);
    assert.ok(limitationTexts(h.receipt(edited)).some((item: string) => /but the run changed project files with Claude Code's file tools\. .*Recorded so triage accuracy can be measured/.test(item)));
    writeFileSync(join(h.stateDir, "council", `${h.run.runId}.json`), JSON.stringify({ status: "OK", triage: { status: "CHANGE_REQUESTED" } }));
    h.judged.length = 0;
    const outcome = await h.stop(4, tree, []);
    assert.deepEqual(h.judged, ["src changed", "change requested"]);
    const limitations: string[] = limitationTexts(h.receipt(outcome));
    assert.ok(!limitations.some((item) => triageMiss.test(item)), "no note when triage said a change was asked for");
    assert.ok(limitations.some((item) => /Stop step 'docsjudge' did not run: it runs only when files matching docs\/\*\*\/\*\.txt changed/.test(item)));
    assert.ok(limitations.some((item) => /Stop step 'skipjudge' did not run: it runs only when Supervisor flagged 'skip-verification'/.test(item)));
  });
});

test("gate: without fingerprints, files.changed steps do not run (unknown changes are not changes)", async () => {
  const pkg = flowPackage(
    "edge-files-unknown",
    ["checks", { block: "srcjudge", when: "files.changed(**)" }],
    { checks: { type: "checks" }, srcjudge: { type: "evaluator", prompt: "src", model: "fast", settings: { blocks: "unknown" } } },
    { src: "anything changed" },
  );
  await withGate(pkg, {}, async (h) => {
    const write: HookEventRecord = { schema: EVENT_SCHEMA, receivedAt: "2026-01-01T00:01:00.000Z", sessionId: "s", runId: h.run.runId, event: "PostToolUse", tool: "Edit", path: "src/a.ts", decision: "observed" };
    const outcome = await h.stop(1, { atStart: await h.fingerprint() }, [write]);
    assert.deepEqual(h.judged, []);
    assert.ok(limitationTexts(h.receipt(outcome)).some((item: string) => /Stop step 'srcjudge' did not run/.test(item)));
  });
});
