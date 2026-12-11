import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, runHook } from "@notched/adapter-claude-code";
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
