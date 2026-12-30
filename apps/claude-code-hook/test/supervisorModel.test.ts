import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK_EXIT, runHook, setupForEditionV2, type HookOptions, type SuperviseContext } from "@notched/adapter-claude-code";
import { listLibrary } from "@notched/profiles";
import { createLiveSupervisor } from "../src/supervise.js";
import { createSupervisorModel, type SupervisorLook } from "../src/supervisorModel.js";

const CANDIDATES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../profiles/stand-ins");
const SUPERVISOR = { schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/model", budgets: { maxTotalTokens: 8000, maxCostUsd: 0.02, maxTimeMs: 30000, maxOutputTokens: 800 }, maxDiffChars: 60000 };

/** A project following "Bugfix: Reproduce, Then Diff · Verified", whose inspect block escalates on repeats and churn. */
async function withVerifiedEdition(look: SupervisorLook, fn: (send: (body: object) => ReturnType<typeof runHook>, dir: string, seen: string[]) => Promise<void>, maxWaitMs?: number): Promise<void> {
  const library = mkdtempSync(join(tmpdir(), "notched-supmodel-lib-"));
  const dir = mkdtempSync(join(tmpdir(), "notched-supmodel-"));
  try {
    copyFileSync(join(CANDIDATES, "bugfix-reproduce-then-diff-1.0.json"), join(library, "p.json"));
    writeFileSync(join(dir, "notched.council.json"), "{}");
    writeFileSync(join(dir, "notched.supervisor.json"), JSON.stringify(SUPERVISOR));
    const entry = (await listLibrary({ libraryDir: library })).v2Entries.find((item) => item.profileId === "bugfix-reproduce-then-diff")!;
    const setup = { ...setupForEditionV2(entry, "verified", dir), plan: false, gate: false };
    const seen: string[] = [];
    const supervisor = createLiveSupervisor();
    const escalate = createSupervisorModel({ library: { libraryDir: library }, ...(maxWaitMs ? { maxWaitMs } : {}), look: async (input) => { seen.push(input.evidence); return look(input); } });
    const options: HookOptions = { projectRoot: dir, trackWorkingTree: false, setupRun: async () => setup, supervise: async (context: SuperviseContext) => escalate(context, await supervisor(context)) };
    const send = (body: object) => runHook(JSON.stringify({ session_id: "s", cwd: dir, ...body }), options);
    await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the login bug" });
    await fn(send, dir, seen);
  } finally {
    rmSync(library, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}
const bash = (event: string, command: string) => ({ hook_event_name: event, tool_name: "Bash", tool_input: { command } });

/** Repeats a command until a rule acts on it, as Claude would. */
async function repeatUntilFlagged(send: (body: object) => ReturnType<typeof runHook>, command: string) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const before = await send(bash("PreToolUse", command));
    if (before.exitCode === HOOK_EXIT.block) return before;
    const after = await send(bash("PostToolUse", command));
    if (after.exitCode === HOOK_EXIT.block) return after;
  }
  throw new Error("no rule flagged the repeats");
}

test("when a rule the block escalates on flags the run, the model's advice is added, labelled as model judgment", () =>
  withVerifiedEdition(async () => ({ answer: "Run the failing test with --verbose and read the first error.", model: "vendor/model" }), async (send, dir, seen) => {
    const flagged = await repeatUntilFlagged(send, "pnpm test");
    assert.match(flagged.stderr!, /\(repeat-without-change\)/);
    assert.match(flagged.stderr!, /Supervisor's model \(vendor\/model; model judgment, not proof\): Run the failing test with --verbose/);
    assert.equal(seen.length, 1, "the model looks once per flag, not on ordinary calls");
    assert.match(seen[0]!, /A rule flagged this run: repeat-without-change/);
    assert.match(seen[0]!, /- Bash: pnpm test/);
    const records = readFileSync(join(dir, ".notched", "claude-code", "supervisor-model", `${flagged.record!.runId}.jsonl`), "utf8").trim().split("\n");
    assert.equal(records.length, 1);
    assert.equal(JSON.parse(records[0]!).ok, true);
  }));

test("a rule the block does not escalate on gets no model call", () =>
  withVerifiedEdition(async () => ({ answer: "should not appear" }), async (send, dir, seen) => {
    const result = await send({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "test/login.test.ts"), old_string: "it(", new_string: "it.skip(" } });
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /\(test-disabled\)/);
    assert.doesNotMatch(result.stderr!, /Supervisor's model/);
    assert.equal(seen.length, 0);
  }));

test("when the model fails, the rule still acts and says the model could not look", () =>
  withVerifiedEdition(async () => { throw new Error("no key for openrouter"); }, async (send, dir) => {
    const flagged = await repeatUntilFlagged(send, "pnpm test");
    assert.match(flagged.stderr!, /\(repeat-without-change\)/);
    assert.match(flagged.stderr!, /\(Supervisor's model could not look: no key for openrouter\.\)/);
    assert.ok(existsSync(join(dir, ".notched", "claude-code", "supervisor-model")));
  }));

test("a model that does not answer in time never holds the tool call: the rule acts and says so", () =>
  withVerifiedEdition(() => new Promise(() => undefined), async (send) => {
    // The cancellation message below is the proof the 1 s limit fired; a model that held the call would hang the test.
    // (A wall-clock bound here failed only when the machine was busy.)
    const flagged = await repeatUntilFlagged(send, "pnpm test");
    assert.match(flagged.stderr!, /\(repeat-without-change\)/);
    assert.match(flagged.stderr!, /\(Supervisor's model could not look: it took longer than 1 s \(the request was cancelled; the provider may still charge for it\)\.\)/);
  }, 300));
