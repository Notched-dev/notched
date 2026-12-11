import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOOK_EXIT, runHook, setupForEditionV2, type HookEventRecord, type HookOptions, type RunSetup, type SuperviseContext } from "@notched/adapter-claude-code";
import { listLibrary } from "@notched/profiles";
import { conditionHolds, fileToolChanges } from "../src/flowRun.js";
import { createLiveSupervisor } from "../src/supervise.js";
import { createSupervisorModel } from "../src/supervisorModel.js";

const CANDIDATES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../profiles/stand-ins");
const SUPERVISOR = { schemaVersion: "notched.supervisor/1", provider: "openrouter", model: "vendor/model", budgets: { maxTotalTokens: 8000, maxCostUsd: 0.02, maxTimeMs: 30000, maxOutputTokens: 800 }, maxDiffChars: 60000 };
const bash = (event: string, command: string) => ({ hook_event_name: event, tool_name: "Bash", tool_input: { command } });
const edit = (event: string, dir: string, file: string) => ({ hook_event_name: event, tool_name: "Edit", tool_input: { file_path: join(dir, file), old_string: "a", new_string: "b" } });

type Package = { id: string; blocks: Record<string, Record<string, unknown>>; editions: Array<{ id: string; onTool?: unknown[] }> };
const bugfix = () => JSON.parse(readFileSync(join(CANDIDATES, "bugfix-reproduce-then-diff-1.0.json"), "utf8")) as Package;

/** The setup a prompt gets for one edition of a package written to a scratch library. */
async function setupFor(pkg: Package, editionId: string, t: { after: (fn: () => void) => void }) {
  const library = mkdtempSync(join(tmpdir(), "notched-toolcond-lib-"));
  const project = mkdtempSync(join(tmpdir(), "notched-toolcond-project-"));
  t.after(() => {
    rmSync(library, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  writeFileSync(join(library, "p.json"), JSON.stringify(pkg));
  writeFileSync(join(project, "notched.council.json"), "{}");
  writeFileSync(join(project, "notched.supervisor.json"), JSON.stringify(SUPERVISOR));
  const entry = (await listLibrary({ libraryDir: library })).v2Entries.find((item) => item.profileId === pkg.id)!;
  return { setup: () => setupForEditionV2(entry, editionId, project), library, project };
}

test("the files a run changed, as a tool call sees them: file tools only, inside the project, failed calls left out", () => {
  const events = [
    { event: "PostToolUse", tool: "Edit", path: "src/a.ts" },
    { event: "PostToolUseFailure", tool: "Edit", path: "src/failed.ts" },
    { event: "PreToolUse", tool: "Write", path: "src/not-yet.ts" },
    { event: "PostToolUse", tool: "Bash" },
    { event: "PostToolUse", tool: "Write", path: "C:/elsewhere/x.ts" },
    { event: "PostToolUse", tool: "Write", path: "../sibling/y.ts" },
    { event: "PostToolUse", tool: "NotebookEdit", path: "notes\\n.ipynb" },
  ] as unknown as HookEventRecord[];
  assert.deepEqual(fileToolChanges(events), ["src/a.ts", "notes/n.ipynb"]);
  assert.deepEqual(fileToolChanges(events, { event: "PreToolUse", tool: "Write", path: "test/new.test.ts" }), ["src/a.ts", "notes/n.ipynb", "test/new.test.ts"], "this call's own target counts");
  assert.deepEqual(fileToolChanges(events, { event: "PostToolUseFailure", tool: "Write", path: "test/new.test.ts" }), ["src/a.ts", "notes/n.ipynb"], "a failed call changed nothing");
});

test("conditions at a tool call: no attempt is never 'attempt < N'; a flag on this call counts for supervisor.flagged", () => {
  assert.equal(conditionHolds({ kind: "attempt-below", limit: 5 }, { events: [] }), false, "unknown is false, never true");
  assert.equal(conditionHolds({ kind: "attempt-below", limit: 5 }, { events: [], attempt: 1 }), true);
  assert.equal(conditionHolds({ kind: "supervisor.flagged", rule: "edit-churn" }, { events: [], flaggedNow: "edit-churn" }), true);
  assert.equal(conditionHolds({ kind: "supervisor.flagged", rule: "edit-churn" }, { events: [], flaggedNow: "test-disabled" }), false);
  assert.equal(conditionHolds({ kind: "files.changed", glob: "test/**" }, { events: [], changedFiles: ["test/a/b.test.ts"] }), true);
});

test("setup: a rules block with a tool-call condition is kept apart; conditions a tool call cannot know fail the setup", async (t) => {
  const pkg = bugfix();
  pkg.blocks["after-tests"] = { type: "supervisor-rules", rules: { "repeat-without-change": { limit: 1 } } };
  pkg.editions = pkg.editions.map((edition) => (edition.id === "standard" ? { ...edition, onTool: ["watch", { block: "after-tests", when: "files.changed(test/**)" }] } : edition));
  const { setup } = await setupFor(pkg, "standard", t);
  const run = setup();
  assert.equal(run.supervisorRuleBlocks?.length, 2);
  assert.deepEqual(run.supervisorRuleBlocks![1], { block: "after-tests", when: { kind: "files.changed", glob: "test/**" }, rules: { "repeat-without-change": { action: "nudge", limit: 1 } } });
  assert.ok(run.notes!.some((note) => /'after-tests'.*apply only on tool calls where files\.changed\(test\/\*\*\) holds/.test(note)), run.notes!.join("\n"));

  // 'attempt < N' is valid Profile format on a tool call, but the hook counts attempts only at the stop. (checks.* on a
  // tool call is already refused by the format, which wants a checks block earlier in onStop.)
  const bad = bugfix();
  bad.editions = bad.editions.map((edition) => (edition.id === "standard" ? { ...edition, onTool: [{ block: "watch", when: "attempt < 2" }] } : edition));
  const other = await setupFor(bad, "standard", t);
  assert.throws(() => other.setup(), /has a condition \(attempt < 2\) that the Claude Code hook cannot check at a tool call: the attempt number counts the Stop gate's attempts/);

  const twice = bugfix();
  twice.blocks["inspect-again"] = { ...twice.blocks.inspect };
  twice.editions = twice.editions.map((edition) => (edition.id === "verified" ? { ...edition, onTool: ["watch", "inspect", "inspect-again"] } : edition));
  const second = await setupFor(twice, "verified", t);
  assert.throws(() => second.setup(), /second supervisor-model block; the Claude Code hook runs one per strictness level \('inspect'\)/);
});

/** A live session whose run has these rule blocks. */
async function sessionWithBlocks(blocks: NonNullable<RunSetup["supervisorRuleBlocks"]>, fn: (send: (body: object) => ReturnType<typeof runHook>, dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "notched-toolcond-"));
  const always = Object.assign({}, ...blocks.filter((item) => !item.when).map((item) => item.rules));
  const options: HookOptions = {
    projectRoot: dir,
    supervise: createLiveSupervisor(),
    trackWorkingTree: false,
    setupRun: async () => ({ plan: false, supervise: true, gate: false, requirements: "required" as const, supervisorRuleBlocks: blocks, ...(Object.keys(always).length ? { supervisorRules: always } : {}) }),
  };
  const send = (body: object) => runHook(JSON.stringify({ session_id: "s", cwd: dir, ...body }), options);
  try {
    await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the login bug" });
    await fn(send, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a rules block with files.changed acts only once the run has changed a matching file", () =>
  sessionWithBlocks([
    { block: "base", rules: { "repeat-without-change": { action: "off" } } },
    { block: "after-tests", when: { kind: "files.changed", glob: "test/**" }, rules: { "repeat-without-change": { action: "nudge", limit: 2 } } },
  ], async (send, dir) => {
    for (let index = 0; index < 3; index += 1) assert.equal((await send(bash("PostToolUse", "pnpm test"))).exitCode, HOOK_EXIT.proceed, "repeats are off before a test file changed");
    await send(edit("PostToolUse", dir, "src/login.ts"));
    for (let index = 0; index < 3; index += 1) assert.equal((await send(bash("PostToolUse", "pnpm test"))).exitCode, HOOK_EXIT.proceed, "a source file is not test/**");
    await send(edit("PostToolUse", dir, "test/login.test.ts"));
    assert.equal((await send(bash("PostToolUse", "pnpm test"))).exitCode, HOOK_EXIT.proceed);
    const second = await send(bash("PostToolUse", "pnpm test"));
    assert.equal(second.exitCode, HOOK_EXIT.block, "the conditional block's limit of 2 applies now");
    assert.match(second.stderr!, /\(repeat-without-change\)/);
  }));

test("when no rules block applies, every rule is off except Notched's own protection", () =>
  sessionWithBlocks([{ block: "after-tests", when: { kind: "files.changed", glob: "test/**" }, rules: {} }], async (send, dir) => {
    assert.equal((await send(bash("PreToolUse", "git commit -m wip --no-verify"))).exitCode, HOOK_EXIT.proceed, "skip-verification is off on this call");
    const own = await send({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(dir, ".notched/claude-code/runs/x.json"), content: "{}" } });
    assert.equal(own.exitCode, HOOK_EXIT.block);
    assert.match(own.stderr!, /\(notched-state\)/);
  }));

test("a supervisor-model block with files.changed asks the model only on a flag after a matching change", async (t) => {
  const { setup, library, project } = await setupFor(bugfix(), "verified", t);
  const base = { ...setup(), plan: false, gate: false };
  const run: RunSetup = { ...base, supervisorModel: { ...base.supervisorModel!, when: { kind: "files.changed", glob: "test/**" } } };
  const seen: string[] = [];
  const supervisor = createLiveSupervisor();
  const escalate = createSupervisorModel({ library: { libraryDir: library }, look: async (input) => { seen.push(input.evidence); return { answer: "Read the first error.", model: "vendor/model" }; } });
  const options: HookOptions = { projectRoot: project, trackWorkingTree: false, setupRun: async () => run, supervise: async (context: SuperviseContext) => escalate(context, await supervisor(context)) };
  const send = (body: object) => runHook(JSON.stringify({ session_id: "s", cwd: project, ...body }), options);
  await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the login bug" });
  const flagUntil = async () => {
    for (let index = 0; index < 6; index += 1) {
      const result = await send(bash("PostToolUse", "pnpm test"));
      if (result.exitCode === HOOK_EXIT.block) return result;
    }
    throw new Error("no rule flagged the repeats");
  };
  const before = await flagUntil();
  assert.doesNotMatch(before.stderr!, /Supervisor's model/);
  assert.equal(seen.length, 0, "no matching change yet, so no model call");
  await send(edit("PostToolUse", project, "test/login.test.ts"));
  const after = await flagUntil();
  assert.match(after.stderr!, /Supervisor's model \(vendor\/model; model judgment, not proof\): Read the first error\./);
  assert.equal(seen.length, 1);
});
