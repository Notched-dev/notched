import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseCondition, parseGuardCheck } from "@notched/profiles";
import { EVENT_SCHEMA, RUN_SCHEMA, type HookEventRecord, type InterceptedRun, type RunSetup } from "@notched/adapter-claude-code";
import { listLibrary, validateProfilePackageV2, type FlowCondition } from "@notched/profiles";
import { conditionHolds, describeCondition, globMatches, globToRegExp, loadRunFlow, triageChangeRequested, type ConditionState } from "../src/flowRun.js";

// ------------------------------------------------------------------ globs

test("glob: ** crosses folders, * stays in one folder, ? is one non-slash character", () => {
  const cases: Array<[string, string, boolean]> = [
    ["**/*.ts", "a.ts", true],
    ["**/*.ts", "src/deep/er/a.ts", true],
    ["**/*.ts", "src/a.tsx", false],
    ["src/**", "src/a/b/c.js", true],
    ["src/**", "srcx/a.js", false],
    ["src/**", "lib/src/a.js", false],
    ["src/**/*.test.ts", "src/x.test.ts", true],
    ["src/**/*.test.ts", "src/a/b/x.test.ts", true],
    ["src/**/*.test.ts", "test/src/x.test.ts", false],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "a/xb", false],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/a/b.ts", false],
    ["src/*.ts", "other/src/a.ts", false],
    ["a?.ts", "ab.ts", true],
    ["a?.ts", "a.ts", false],
    ["a?.ts", "abc.ts", false],
    ["**", "anything/at/all.md", true],
  ];
  for (const [glob, path, expected] of cases) assert.equal(globMatches(glob, path), expected, `${glob} vs ${path}`);
});

test("glob: a pattern without a folder matches a file name in any folder, but only the whole name", () => {
  assert.equal(globMatches("*.lock", "yarn.lock"), true);
  assert.equal(globMatches("*.lock", "deep/pkg/yarn.lock"), true);
  assert.equal(globMatches("*.lock", "yarn.lock.bak"), false);
  assert.equal(globMatches("package.json", "packages/a/package.json"), true);
  assert.equal(globMatches("package.json", "packages/a/my-package.json"), false, "a name match is anchored at a folder boundary");
});

test("glob: regex characters in a glob are literal", () => {
  assert.equal(globMatches("a.ts", "abts"), false, "a dot is a dot");
  assert.equal(globMatches("a+b.ts", "a+b.ts"), true);
  assert.equal(globMatches("a+b.ts", "aab.ts"), false);
  assert.equal(globMatches("[ab].ts", "[ab].ts"), true);
  assert.equal(globMatches("[ab].ts", "a.ts"), false, "no character classes");
  assert.equal(globMatches("$x^.ts", "$x^.ts"), true);
  assert.equal(globMatches("{a,b}.ts", "a.ts"), false, "no brace expansion");
  assert.doesNotThrow(() => globToRegExp("a|b(c"));
  assert.equal(globMatches("a|b", "a"), false, "an alternation character cannot widen the match");
});

test("glob: Windows backslashes in the path are read as folder separators", () => {
  assert.equal(globMatches("src/**/*.ts", "src\\a\\b.ts"), true);
  assert.equal(globMatches("src/*.ts", "src\\a\\b.ts"), false, "a single * still stops at a backslash folder");
  assert.equal(globMatches("*.lock", "deep\\yarn.lock"), true);
});

test("a glob that could never match (backslashes, a leading ./ or /) is rejected by the format, so no guard silently passes on it", () => {
  for (const glob of [String.raw`src\**`, String.raw`src\*.ts`, "./src/*.ts", "/src/*.ts"]) {
    assert.equal(parseGuardCheck(`files-unchanged(${glob})`), undefined, glob);
    assert.equal(parseCondition(`files.changed(${glob})`), undefined, glob);
  }
  assert.deepEqual(parseGuardCheck("files-unchanged(src/**)"), { kind: "files-unchanged", glob: "src/**" });
});

// ------------------------------------------------------------------ conditions

const state = (over: Partial<ConditionState> = {}): ConditionState => ({ attempt: 1, events: [], ...over });
const flagged = (rule: string): HookEventRecord => ({ schema: EVENT_SCHEMA, receivedAt: "2026-01-01T00:00:00.000Z", sessionId: "s", event: "PreToolUse", decision: "observed", supervisor: { action: "nudge", rule } });

test("conditions: no condition always holds", () => {
  assert.equal(conditionHolds(undefined, state()), true);
});

test("conditions: unknown check state is never read as passed or failed", () => {
  assert.equal(conditionHolds({ kind: "checks.passed" }, state()), false);
  assert.equal(conditionHolds({ kind: "checks.failed" }, state()), false);
  assert.equal(conditionHolds({ kind: "checks.passed" }, state({ checksPassed: false, checksFailed: true })), false);
  assert.equal(conditionHolds({ kind: "checks.failed" }, state({ checksPassed: false, checksFailed: true })), true);
  assert.equal(conditionHolds({ kind: "checks.passed" }, state({ checksPassed: true, checksFailed: false })), true);
});

test("conditions: attempt < N holds for attempts 1..N-1 only, and attempt < 1 never holds", () => {
  const below2: FlowCondition = { kind: "attempt-below", limit: 2 };
  assert.equal(conditionHolds(below2, state({ attempt: 1 })), true);
  assert.equal(conditionHolds(below2, state({ attempt: 2 })), false);
  assert.equal(conditionHolds(below2, state({ attempt: 3 })), false);
  assert.equal(conditionHolds({ kind: "attempt-below", limit: 1 }, state({ attempt: 1 })), false);
  assert.equal(describeCondition(below2), "this is attempt 1 or earlier");
});

test("conditions: triage holds only on an explicit change request", () => {
  const triage: FlowCondition = { kind: "triage.changeRequested" };
  assert.equal(conditionHolds(triage, state()), false, "no triage record is not a change request");
  assert.equal(conditionHolds(triage, state({ changeRequested: false })), false);
  assert.equal(conditionHolds(triage, state({ changeRequested: true })), true);
});

test("conditions: supervisor.flagged matches the exact rule only", () => {
  const cond: FlowCondition = { kind: "supervisor.flagged", rule: "test-disabled" };
  assert.equal(conditionHolds(cond, state({ events: [] })), false);
  assert.equal(conditionHolds(cond, state({ events: [flagged("skip-verification")] })), false);
  assert.equal(conditionHolds(cond, state({ events: [flagged("skip-verification"), flagged("test-disabled")] })), true);
});

test("conditions: files.changed is false when git could not list changes or nothing changed", () => {
  const cond: FlowCondition = { kind: "files.changed", glob: "src/**/*.ts" };
  assert.equal(conditionHolds(cond, state()), false, "undefined changedFiles (git could not compare) is not a change");
  assert.equal(conditionHolds(cond, state({ changedFiles: [] })), false);
  assert.equal(conditionHolds(cond, state({ changedFiles: ["docs/a.md"] })), false);
  assert.equal(conditionHolds(cond, state({ changedFiles: ["docs/a.md", "src/x/y.ts"] })), true);
  assert.equal(conditionHolds(cond, state({ changedFiles: ["src\\x\\y.ts"] })), true);
});

// ------------------------------------------------------------------ triage records

function interceptedRun(runId: string, setup?: RunSetup): InterceptedRun {
  return { schema: RUN_SCHEMA, runId, flowId: "flow-edge", sessionId: "s", status: "active", startedAt: "2026-01-01T00:00:00.000Z", prompt: { sha256: "0".repeat(64), length: 1 }, ...(setup ? { setup } : {}) };
}

test("triage record: missing, broken, or failed Council records are undefined, never a change request", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "notched-edge-triage-"));
  try {
    mkdirSync(join(stateDir, "council"));
    const put = (runId: string, body: string) => writeFileSync(join(stateDir, "council", `${runId}.json`), body);
    assert.equal(await triageChangeRequested(stateDir, interceptedRun("none")), undefined);
    put("broken", "{not json");
    assert.equal(await triageChangeRequested(stateDir, interceptedRun("broken")), undefined);
    put("failed", JSON.stringify({ status: "FAILED" }));
    assert.equal(await triageChangeRequested(stateDir, interceptedRun("failed")), undefined, "a failed Council run says nothing about the prompt");
    put("no-change", JSON.stringify({ status: "OK", triage: { status: "NO_CHANGE_REQUESTED" } }));
    assert.equal(await triageChangeRequested(stateDir, interceptedRun("no-change")), false);
    put("not-needed", JSON.stringify({ status: "NOT_NEEDED" }));
    assert.equal(await triageChangeRequested(stateDir, interceptedRun("not-needed")), false);
    put("change", JSON.stringify({ status: "OK", triage: { status: "CHANGE_REQUESTED" } }));
    assert.equal(await triageChangeRequested(stateDir, interceptedRun("change")), true);
    put("ok", JSON.stringify({ status: "OK" }));
    assert.equal(await triageChangeRequested(stateDir, interceptedRun("ok")), true);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ loadRunFlow

const FLOW = {
  schemaVersion: "notched.profile/2",
  id: "edge-flow",
  version: "1.0",
  displayName: "Edge Flow",
  metadata: { publisherId: "candidate", summary: "Candidate: edge tests." },
  prompts: { guide: { text: "Original guidance." } },
  blocks: {
    guide: { type: "agent-guidance", prompt: "guide" },
    checks: { type: "checks" },
    gate: { type: "gate" },
  },
  editions: [{ id: "standard", label: "Standard", onPrompt: ["guide"], onTool: [], onStop: ["checks", "gate"] }],
  defaultEditionId: "standard",
};

async function withLibrary(fn: (library: { libraryDir: string; builtInDir: string }) => Promise<void>): Promise<void> {
  const libraryDir = mkdtempSync(join(tmpdir(), "notched-edge-lib-"));
  const builtInDir = mkdtempSync(join(tmpdir(), "notched-edge-builtin-"));
  try {
    await fn({ libraryDir, builtInDir });
  } finally {
    rmSync(libraryDir, { recursive: true, force: true });
    rmSync(builtInDir, { recursive: true, force: true });
  }
}

const v2Setup = (profile: NonNullable<RunSetup["profile"]>): RunSetup => ({ plan: false, supervise: false, gate: true, requirements: "required", flow: "notched.profile/2", profile });

test("loadRunFlow: nothing to load for a v1 run, a run without setup, or a v2 run without a profile", async () => {
  await withLibrary(async (library) => {
    assert.equal(await loadRunFlow(undefined, library), undefined);
    assert.equal(await loadRunFlow({ plan: false, supervise: false, gate: true, requirements: "required" }, library), undefined);
    assert.equal(await loadRunFlow({ plan: false, supervise: false, gate: true, requirements: "required", flow: "notched.profile/2" }, library), undefined);
  });
});

test("loadRunFlow: the exact package loads; a package changed after the run started is refused, not followed", async () => {
  await withLibrary(async (library) => {
    assert.deepEqual(validateProfilePackageV2(FLOW).errors, []);
    const file = join(library.libraryDir, "edge-flow-1.0.json");
    writeFileSync(file, JSON.stringify(FLOW));
    const entry = (await listLibrary(library)).v2Entries.find((item) => item.profileId === "edge-flow");
    assert.ok(entry, "the package is listed");
    const chosen = { profileId: "edge-flow", version: "1.0", intensityId: "standard", packageHash: entry!.packageHash };

    const loaded = await loadRunFlow(v2Setup(chosen), library);
    assert.ok(loaded && "graph" in loaded, "the exact package loads");
    assert.equal(loaded.graph.editionId, "standard");

    // Same id and version, different contents: published versions are immutable, so the run must not follow it.
    writeFileSync(file, JSON.stringify({ ...FLOW, prompts: { guide: { text: "Swapped guidance." } } }));
    const changed = await loadRunFlow(v2Setup(chosen), library);
    assert.ok(changed && "problem" in changed, "a changed package is a problem");
    assert.match(changed.problem, /edge-flow@1\.0/);
    assert.match(changed.problem, /no longer in the library with the same contents/);
  });
});

test("loadRunFlow: a wrong hash, an unknown version, or a removed package is a problem", async () => {
  await withLibrary(async (library) => {
    writeFileSync(join(library.libraryDir, "edge-flow-1.0.json"), JSON.stringify(FLOW));
    const entry = (await listLibrary(library)).v2Entries.find((item) => item.profileId === "edge-flow")!;
    const wrongHash = await loadRunFlow(v2Setup({ profileId: "edge-flow", version: "1.0", intensityId: "standard", packageHash: `sha256:${"0".repeat(64)}` }), library);
    assert.ok(wrongHash && "problem" in wrongHash);
    const wrongVersion = await loadRunFlow(v2Setup({ profileId: "edge-flow", version: "1.1", intensityId: "standard", packageHash: entry.packageHash }), library);
    assert.ok(wrongVersion && "problem" in wrongVersion);
    rmSync(join(library.libraryDir, "edge-flow-1.0.json"));
    const removed = await loadRunFlow(v2Setup({ profileId: "edge-flow", version: "1.0", intensityId: "standard", packageHash: entry.packageHash }), library);
    assert.ok(removed && "problem" in removed);
  });
});
