import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, runHook } from "@notched/adapter-claude-code";
import { decideApproval, isApproved, listApprovals, requestApproval } from "@notched/home";
import { checkDefinitionChange } from "../src/checkChanges.js";
import { createLiveSupervisor } from "../src/supervise.js";

const PACKAGE = JSON.stringify({ name: "app", scripts: { test: "vitest run", build: "tsc" }, dependencies: {} }, null, 2);

test("changing or removing an existing test script is caught; other package.json edits are not", () => {
  assert.match(checkDefinitionChange("package.json", "Edit", { old_string: '"test": "vitest run"', new_string: '"test": "exit 0"' }, PACKAGE)!, /"test" script/);
  assert.match(checkDefinitionChange("package.json", "Write", { content: JSON.stringify({ name: "app", scripts: {} }) }, PACKAGE)!, /changes or removes/);
  assert.equal(checkDefinitionChange("package.json", "Edit", { old_string: '"build": "tsc"', new_string: '"build": "tsc -b"' }, PACKAGE), undefined);
  assert.equal(checkDefinitionChange("package.json", "Edit", { old_string: '"dependencies": {}', new_string: '"dependencies": { "zod": "^3" }' }, PACKAGE), undefined);
  assert.match(checkDefinitionChange("package.json", "MultiEdit", { edits: [{ old_string: "vitest run", new_string: "vitest run --passWithNoTests" }] }, PACKAGE)!, /"test" script/);
});

test("adding a test or typecheck script for the first time, or creating the files, is allowed", () => {
  assert.equal(checkDefinitionChange("package.json", "Edit", { old_string: '"build": "tsc"', new_string: '"build": "tsc",\n    "typecheck": "tsc --noEmit"' }, PACKAGE), undefined);
  assert.equal(checkDefinitionChange("package.json", "Write", { content: PACKAGE }, undefined), undefined);
  assert.equal(checkDefinitionChange("notched.config.json", "Write", { content: "{}" }, undefined), undefined);
});

test("editing an existing notched.config.json is caught", () => {
  assert.match(checkDefinitionChange("notched.config.json", "Write", { content: "{}" }, '{"checks": []}')!, /defines the checks Notched runs/);
  assert.equal(checkDefinitionChange("notched.config.json", "Write", { content: '{"checks": []}' }, '{"checks": []}'), undefined);
});

test("the live supervisor blocks the edit before it happens, reading the file from the project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-check-change-"));
  try {
    writeFileSync(join(dir, "package.json"), PACKAGE);
    const options = { projectRoot: dir, supervise: createLiveSupervisor(), trackWorkingTree: false };
    const send = (body: object) => runHook(JSON.stringify({ session_id: "c", cwd: dir, ...body }), options);
    await send({ hook_event_name: "UserPromptSubmit", prompt: "make the tests pass" });
    const result = await send({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "package.json"), old_string: '"test": "vitest run"', new_string: '"test": "exit 0"' } });
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /Notched Supervisor stopped this action \(check-changed\)/);
    const fine = await send({ hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "package.json"), old_string: '"build": "tsc"', new_string: '"build": "tsc -b"' } });
    assert.equal(fine.exitCode, HOOK_EXIT.proceed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("1-2: a stopped check change is a request in Desktop; after the user allows it the same edit goes through in that run, for 10 minutes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-check-change-"));
  try {
    const config = JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "test-suite", command: ["npm", "test"], workingDirectory: ".", timeoutMs: 1000 }] });
    writeFileSync(join(dir, "notched.config.json"), config);
    const options = { projectRoot: dir, supervise: createLiveSupervisor(), trackWorkingTree: false };
    const send = (body: object) => runHook(JSON.stringify({ session_id: "c", cwd: dir, ...body }), options);
    await send({ hook_event_name: "UserPromptSubmit", prompt: "rename the test check" });
    const rename = { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "notched.config.json"), old_string: '"id":"test-suite"', new_string: '"id":"test"' } };
    const first = await send(rename);
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr!, /The user can allow this one change in Notched Desktop \(Overview, "Waiting for you"\), for 10 minutes in this run/);
    const mine = async () => (await listApprovals()).filter((item) => item.path === "notched.config.json" && item.projectPath === dir);
    const [request] = await mine();
    assert.equal(request?.path, "notched.config.json");
    assert.equal(request?.status, "pending");
    assert.equal((await send(rename)).exitCode, HOOK_EXIT.block, "still blocked while waiting");
    assert.equal((await mine()).length, 1, "asking again does not add a second request");

    await decideApproval(request!.projectId, request!.id, "allow");
    const allowed = await send(rename);
    assert.equal(allowed.exitCode, HOOK_EXIT.proceed);
    assert.equal(await isApproved(dir, { runId: request!.runId, rule: "check-changed", path: "notched.config.json" }, { now: new Date(Date.now() + 11 * 60_000) }), false, "the allowance runs out");
    assert.equal(await isApproved(dir, { runId: "another-run", rule: "check-changed", path: "notched.config.json" }), false, "and holds for that run only");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a denied request stays blocked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-check-change-"));
  try {
    const request = await requestApproval(dir, { runId: "r1", rule: "check-changed", path: "notched.config.json", reason: "x" });
    await decideApproval(request.projectId, request.id, "deny");
    assert.equal(await isApproved(dir, { runId: "r1", rule: "check-changed", path: "notched.config.json" }), false);
    assert.equal(await decideApproval(request.projectId, request.id, "allow"), undefined, "a decided request cannot be decided again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the first notched.config.json: a shell command is blocked and told the way that works, the Write tool may, and changing it afterwards may not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-check-change-"));
  try {
    const options = { projectRoot: dir, supervise: createLiveSupervisor(), trackWorkingTree: false };
    const send = (tool_name: string, tool_input: object) => runHook(JSON.stringify({ session_id: "f", cwd: dir, hook_event_name: "PreToolUse", tool_name, tool_input }), options);
    await runHook(JSON.stringify({ session_id: "f", cwd: dir, hook_event_name: "UserPromptSubmit", prompt: "yes, add them" }), options);
    const file = join(dir, "notched.config.json"), content = JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "test", command: ["python", "test.py"], workingDirectory: "business", timeoutMs: 600000 }] });
    const shell = await send("Bash", { command: `cat > notched.config.json <<'EOF'\n${content}\nEOF` });
    assert.equal(shell.exitCode, HOOK_EXIT.block);
    assert.match(shell.stderr!, /create it with your Write tool instead: that is allowed/);
    assert.equal((await send("Write", { file_path: file, content })).exitCode, HOOK_EXIT.proceed);
    writeFileSync(file, content);
    assert.equal((await send("Write", { file_path: file, content: content.replace("test.py", "other.py") })).exitCode, HOOK_EXIT.block);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
