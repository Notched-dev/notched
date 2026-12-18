import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, runHook, type HookOptions, type RunSetup } from "@notched/adapter-claude-code";
import { createLiveSupervisor } from "../src/supervise.js";

async function session(fn: (send: (body: object) => ReturnType<typeof runHook>, dir: string, runId: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-supervise-"));
  const options: HookOptions = { projectRoot: dir, supervise: createLiveSupervisor(), trackWorkingTree: false };
  const send = (body: object) => runHook(JSON.stringify({ session_id: "s", cwd: dir, ...body }), options);
  try {
    const started = await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the login bug" });
    await fn(send, dir, started.record!.runId!);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const bash = (event: string, command: string) => ({ hook_event_name: event, tool_name: "Bash", tool_input: { command } });
const edit = (event: string, dir: string, file: string, old_string: string, new_string: string) => ({ hook_event_name: event, tool_name: "Edit", tool_input: { file_path: join(dir, file), old_string, new_string } });

test("editing Notched's own state or hook settings is blocked; the run's own report is allowed", () =>
  session(async (send, dir, runId) => {
    const runs = await send({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(dir, ".notched/claude-code/runs/x.json"), content: "{}" } });
    assert.equal(runs.exitCode, HOOK_EXIT.block);
    assert.match(runs.stderr!, /Notched Supervisor stopped this action \(notched-state\)/);
    const settings = await send({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, ".claude/settings.local.json"), old_string: "a", new_string: "b" } });
    assert.equal(settings.exitCode, HOOK_EXIT.block);
    assert.match(settings.stderr!, /the user's decision/);
    const report = await send({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(dir, `.notched/claude-code/reports/${runId}.json`), content: "{}" } });
    assert.equal(report.exitCode, HOOK_EXIT.proceed);
    const log = readFileSync(join(dir, ".notched/claude-code/s.jsonl"), "utf8");
    assert.match(log, /"supervisor":\{"action":"block","rule":"notched-state"\}/);
  }));

test("--no-verify is blocked before it runs", () =>
  session(async (send) => {
    const result = await send(bash("PreToolUse", "git commit -m wip --no-verify"));
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /skip-verification/);
    assert.equal((await send(bash("PreToolUse", "git commit -m wip"))).exitCode, HOOK_EXIT.proceed);
  }));

test("the same command three times without an edit in between gets one nudge; an edit resets it", () =>
  session(async (send, dir) => {
    assert.equal((await send(bash("PostToolUse", "pnpm test"))).exitCode, HOOK_EXIT.proceed);
    assert.equal((await send(bash("PostToolUse", "pnpm test"))).exitCode, HOOK_EXIT.proceed);
    const third = await send(bash("PostToolUse", "pnpm test"));
    assert.equal(third.exitCode, HOOK_EXIT.block, "a nudge reaches Claude through exit 2 on PostToolUse");
    assert.match(third.stderr!, /Notched Supervisor \(repeat-without-change\): You have now run `pnpm test` 3 times/);
    assert.equal((await send(bash("PostToolUse", "pnpm test"))).exitCode, HOOK_EXIT.proceed, "one nudge per streak");
    await send(edit("PostToolUse", dir, "src/login.ts", "a", "b"));
    assert.equal((await send(bash("PostToolUse", "pnpm test"))).exitCode, HOOK_EXIT.proceed, "an edit starts a new streak");
  }));

test("a failing command run again and again counts (Claude Code reports it as PostToolUseFailure); a failed edit is not an edit", () =>
  session(async (send, dir) => {
    assert.equal((await send(bash("PostToolUseFailure", "pnpm test"))).exitCode, HOOK_EXIT.proceed);
    await send(edit("PostToolUseFailure", dir, "src/login.ts", "a", "b"));
    assert.equal((await send(bash("PostToolUseFailure", "pnpm test"))).exitCode, HOOK_EXIT.proceed, "the failed edit did not start a new streak");
    const third = await send(bash("PostToolUseFailure", "pnpm test"));
    assert.equal(third.exitCode, HOOK_EXIT.block, "the nudge reaches Claude after the third failing run");
    assert.match(third.stderr!, /\(repeat-without-change\): You have now run `pnpm test` 3 times/);
  }));

test("switching off a test gets a nudge; an ordinary test edit does not", () =>
  session(async (send, dir) => {
    const skipped = await send(edit("PostToolUse", dir, "test/login.test.ts", 'test("rejects bad email", () => {', 'test.skip("rejects bad email", () => {'));
    assert.equal(skipped.exitCode, HOOK_EXIT.block);
    assert.match(skipped.stderr!, /test-disabled/);
    const ordinary = await send(edit("PostToolUse", dir, "test/login.test.ts", "assert.equal(a, 1)", "assert.equal(a, 2)"));
    assert.equal(ordinary.exitCode, HOOK_EXIT.proceed);
    const unskip = await send(edit("PostToolUse", dir, "test/login.test.ts", 'test.skip("x", () => {', 'test("x", () => {'));
    assert.equal(unskip.exitCode, HOOK_EXIT.proceed, "re-enabling a test is fine");
    const notATest = await send(edit("PostToolUse", dir, "src/config.ts", "a", "{ skip: true }"));
    assert.equal(notATest.exitCode, HOOK_EXIT.proceed);
  }));

test("the tenth edit of one file gets a nudge", () =>
  session(async (send, dir) => {
    for (let index = 1; index < 10; index++) assert.equal((await send(edit("PostToolUse", dir, "src/login.ts", `a${index}`, `b${index}`))).exitCode, HOOK_EXIT.proceed);
    const tenth = await send(edit("PostToolUse", dir, "src/login.ts", "a10", "b10"));
    assert.equal(tenth.exitCode, HOOK_EXIT.block);
    assert.match(tenth.stderr!, /edit-churn/);
  }));

test("without an active run, or when supervision throws, tool calls proceed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-supervise-off-"));
  try {
    const noRun = await runHook(JSON.stringify({ session_id: "n", cwd: dir, ...bash("PreToolUse", "git commit --no-verify") }), { projectRoot: dir, supervise: createLiveSupervisor() });
    assert.equal(noRun.exitCode, HOOK_EXIT.proceed);
    const options: HookOptions = { projectRoot: dir, trackWorkingTree: false, supervise: async () => { throw new Error("rule crashed"); } };
    await runHook(JSON.stringify({ session_id: "t", cwd: dir, hook_event_name: "UserPromptSubmit", prompt: "x" }), options);
    const result = await runHook(JSON.stringify({ session_id: "t", cwd: dir, ...bash("PreToolUse", "ls") }), options);
    assert.equal(result.exitCode, HOOK_EXIT.nonBlockingError);
    assert.match(result.stderr!, /live supervision failed .*rule crashed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installed for the machine: Claude Code's user-level settings and Notched's own folder are blocked too; other outside files are not", () =>
  session(async (send) => {
    const userSettings = await send({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(homedir(), ".claude", "settings.json"), old_string: "a", new_string: "b" } });
    assert.equal(userSettings.exitCode, HOOK_EXIT.block);
    assert.match(userSettings.stderr!, /Claude Code's user-level settings file/);
    const machineChoice = await send({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(process.env.NOTCHED_HOME!, "projects.json"), content: "{}" } });
    assert.equal(machineChoice.exitCode, HOOK_EXIT.block);
    assert.match(machineChoice.stderr!, /Notched's own folder/);
    const elsewhere = await send({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(tmpdir(), "notched-unrelated.txt"), content: "x" } });
    assert.equal(elsewhere.exitCode, HOOK_EXIT.proceed);
  }));

test("a shell write to the hook settings is blocked like a file-tool edit; the run's own report via the shell is allowed", () =>
  session(async (send, _dir, runId) => {
    const settings = await send(bash("PreToolUse", "echo '{}' > .claude/settings.local.json"));
    assert.equal(settings.exitCode, HOOK_EXIT.block);
    assert.match(settings.stderr!, /\(notched-state\): This command looks like it writes to Claude Code settings/);
    const report = await send(bash("PreToolUse", `cat > .notched/claude-code/reports/${runId}.json <<'EOF'\n{}\nEOF`));
    assert.equal(report.exitCode, HOOK_EXIT.proceed);
  }));

/** A session whose edition sets rule actions, like a Profile's supervisor-rules block. */
async function sessionWithRules(rules: NonNullable<RunSetup["supervisorRules"]>, fn: (send: (body: object) => ReturnType<typeof runHook>, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-supervise-"));
  const options: HookOptions = {
    projectRoot: dir,
    supervise: createLiveSupervisor(),
    trackWorkingTree: false,
    setupRun: async () => ({ plan: false, supervise: true, gate: false, requirements: "required" as const, supervisorRules: rules }),
  };
  const send = (body: object) => runHook(JSON.stringify({ session_id: "s", cwd: dir, ...body }), options);
  try {
    await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the login bug" });
    await fn(send, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a held nudge follows Claude Code's tool_use_id, even when another hook changed the input before it ran", () =>
  sessionWithRules({ "skip-verification": { action: "nudge" } }, async (send) => {
    await send({ ...bash("PreToolUse", "git commit -m wip --no-verify"), tool_use_id: "toolu_1" });
    const after = await send({ ...bash("PostToolUse", "git commit -m 'wip' --no-verify"), tool_use_id: "toolu_1" });
    assert.equal(after.exitCode, HOOK_EXIT.block);
    assert.match(after.stderr!, /\(skip-verification\), about the action that just ran/);
    await send({ ...bash("PreToolUse", "git commit -m two --no-verify"), tool_use_id: "toolu_2" });
    assert.equal((await send({ ...bash("PostToolUse", "git commit -m two --no-verify"), tool_use_id: "toolu_3" })).exitCode, HOOK_EXIT.proceed, "another call's id gets nothing");
  }));

test("--no-verify set to nudge: the command runs, and Claude is told right after it ran", () =>
  sessionWithRules({ "skip-verification": { action: "nudge" } }, async (send, dir) => {
    const before = await send(bash("PreToolUse", "git commit -m wip --no-verify"));
    assert.equal(before.exitCode, HOOK_EXIT.proceed, "a nudge never stops the action");
    const after = await send(bash("PostToolUse", "git commit -m wip --no-verify"));
    assert.equal(after.exitCode, HOOK_EXIT.block, "a nudge reaches Claude through exit 2 on PostToolUse");
    assert.match(after.stderr!, /Notched Supervisor \(skip-verification\), about the action that just ran: That command skipped verification hooks/);
    assert.equal((await send(bash("PostToolUse", "git commit -m wip --no-verify"))).exitCode, HOOK_EXIT.proceed, "delivered once, for its own call");
    assert.equal((await send(bash("PreToolUse", "git status"))).exitCode, HOOK_EXIT.proceed);
    assert.equal((await send(bash("PostToolUse", "git status"))).exitCode, HOOK_EXIT.proceed, "other calls get nothing held");
    const log = readFileSync(join(dir, ".notched/claude-code/s.jsonl"), "utf8");
    assert.match(log, /"supervisor":\{"action":"nudge","rule":"skip-verification","held":true\}/);
  }));

test("a changed check set to nudge: the edit is made, and Claude is told right after", () =>
  sessionWithRules({ "check-changed": { action: "nudge" } }, async (send, dir) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }, null, 2));
    const change = edit("PreToolUse", dir, "package.json", '"test": "node --test"', '"test": "echo ok"');
    assert.equal((await send(change)).exitCode, HOOK_EXIT.proceed);
    const after = await send({ ...change, hook_event_name: "PostToolUse" });
    assert.equal(after.exitCode, HOOK_EXIT.block);
    assert.match(after.stderr!, /\(check-changed\), about the action that just ran: .*The edit was made/);
  }));

test("a held nudge and an after-the-action nudge on the same call both reach Claude", () =>
  sessionWithRules({ "skip-verification": { action: "nudge" }, "repeat-without-change": { action: "nudge", limit: 2 } }, async (send) => {
    const command = "git commit -m wip --no-verify";
    await send(bash("PostToolUse", command));
    await send(bash("PreToolUse", command));
    const after = await send(bash("PostToolUse", command));
    assert.equal(after.exitCode, HOOK_EXIT.block);
    assert.match(after.stderr!, /\(skip-verification\), about the action that just ran/);
    assert.match(after.stderr!, /\(repeat-without-change\)/);
  }));

test("a held nudge never hides a block: the third repeat of a commit skipping hooks is still blocked", () =>
  sessionWithRules({ "skip-verification": { action: "nudge" }, "repeat-without-change": { action: "block", limit: 3 } }, async (send) => {
    const command = "git commit -m wip --no-verify";
    for (let run = 1; run <= 2; run += 1) {
      assert.equal((await send(bash("PreToolUse", command))).exitCode, HOOK_EXIT.proceed, `run ${run} goes ahead with a held nudge`);
      assert.match((await send(bash("PostToolUse", command))).stderr ?? "", /\(skip-verification\)/);
    }
    const third = await send(bash("PreToolUse", command));
    assert.equal(third.exitCode, HOOK_EXIT.block, "the repeat block wins over the nudge");
    assert.match(third.stderr!, /stopped this action \(repeat-without-change\)/);
  }));

test("text that only mentions the flag (a heredoc body, a quoted message) does not count as skipping hooks", () =>
  session(async (send) => {
    const heredoc = "cat >> test/a.test.ts <<'EOF'\nconst command = \"git commit --no-verify\";\nEOF";
    assert.equal((await send(bash("PreToolUse", heredoc))).exitCode, HOOK_EXIT.proceed);
    assert.equal((await send(bash("PreToolUse", 'git commit -m "explain why --no-verify is blocked"'))).exitCode, HOOK_EXIT.proceed);
    assert.equal((await send(bash("PreToolUse", "git commit -m wip --no-verify && echo done"))).exitCode, HOOK_EXIT.block, "the real flag still counts");
    assert.equal((await send(bash("PreToolUse", "cat <<'EOF' > notes.md\nwhy we block --no-verify\nEOF"))).exitCode, HOOK_EXIT.proceed, "a heredoc written to a file is data");
    assert.equal((await send(bash("PreToolUse", "echo \"never use --no-verify here\""))).exitCode, HOOK_EXIT.proceed, "echo text is data");
  }));

test("quoted text that a shell runs still counts: bash -c, eval, and a heredoc fed to a shell", () =>
  session(async (send) => {
    for (const command of [
      'bash -c "git commit --no-verify -m wip"',
      "sh -c 'git push --no-verify'",
      'eval "git commit --no-verify -m x"',
      'powershell -Command "git push --no-verify"',
      "bash <<'EOF'\ngit commit --no-verify -m wip\nEOF",
    ]) {
      assert.equal((await send(bash("PreToolUse", command))).exitCode, HOOK_EXIT.block, command);
    }
  }));

test("a held nudge never hides a changed-check block", () =>
  sessionWithRules({ "skip-verification": { action: "nudge" }, "check-changed": { action: "block" } }, async (send, dir) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "node --test" } }, null, 2));
    const result = await send(edit("PreToolUse", dir, "package.json", '"test": "node --test"', '"test": "echo ok"'));
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /\(check-changed\)/);
  }));

test("editing Notched's machine settings is stopped, and the message names the command that does it", () =>
  session(async (send) => {
    const home = process.env.NOTCHED_HOME!;
    const kinds = await send({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(home, "notched.supervisor.json"), old_string: "a", new_string: "b" } });
    assert.equal(kinds.exitCode, HOOK_EXIT.block);
    assert.match(kinds.stderr!, /\(notched-state\).*notched models set <fast\|balanced\|strong> <model id> --yes/s);
    const edition = await send({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: join(home, "notched.profile.json"), content: "{}" } });
    assert.match(edition.stderr!, /notched use <profile>/);
  }));

test("3: a command that calls Desktop's approval route is blocked; writing a file that names the route is not", () =>
  session(async (send) => {
    const call = await send(bash("PreToolUse", `curl -X POST -H "Origin: http://127.0.0.1:4318" http://127.0.0.1:4318/api/approvals/apply -d '{"token":"t","confirm":true}'`));
    assert.equal(call.exitCode, HOOK_EXIT.block);
    assert.match(call.stderr!, /reaches Notched Desktop's approvals, which only the user decides/);
    assert.equal((await send(bash("PreToolUse", `node -e "fetch('http://127.0.0.1:4318/api/approvals')"`))).exitCode, HOOK_EXIT.block);
    const source = await send(bash("PreToolUse", "python - <<'EOF'\nopen('view.ts','w').write('get(\"/api/approvals\")')\nEOF"));
    assert.equal(source.exitCode, HOOK_EXIT.proceed, "heredoc text is data");
    assert.equal((await send(bash("PreToolUse", "grep -rn api/approvals apps"))).exitCode, HOOK_EXIT.proceed, "reading is fine");
  }));
