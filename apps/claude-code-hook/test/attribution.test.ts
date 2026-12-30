import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, runHook, type HookOptions } from "@notched/adapter-claude-code";
import { attributeFiles, describeFailure, explainFailure, filesInOutput } from "../src/attribution.js";
import { createCoreStopGate } from "../src/gate.js";
import { commitAll } from "../../../scripts/test-repo.js";

function gitProject(failingOutput: string): string {
  const dir = mkdtempSync(join(tmpdir(), "notched-attr-"));
  writeFileSync(join(dir, "mine.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "theirs.ts"), "export const b = 1;\n");
  writeFileSync(join(dir, ".gitignore"), ".notched/\n");
  writeFileSync(
    join(dir, "notched.config.json"),
    JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "typecheck", command: ["node", "-e", `console.log(${JSON.stringify(failingOutput)}); process.exit(2)`], workingDirectory: ".", timeoutMs: 30000 }] }),
  );
  commitAll(dir);
  return dir;
}
const options = (dir: string): HookOptions => ({ projectRoot: dir, stopGate: createCoreStopGate() });
const event = (dir: string, body: object) => JSON.stringify({ session_id: "a", cwd: dir, ...body });

test("file paths in check output are read as project files", () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-attr-paths-"));
  try {
    writeFileSync(join(dir, "a.ts"), "");
    writeFileSync(join(dir, "b.test.ts"), "");
    const output = [
      "a.ts(3,5): error TS2345: nope",
      `${join(dir, "b.test.ts")}:12:3`,
      `file:///${join(dir, "a.ts").replaceAll("\\", "/")}:1`,
      "node_modules/x/index.js:1",
      "missing.ts(1,1): error",
    ].join("\n");
    assert.deepEqual(filesInOutput(output, dir), ["a.ts", "b.test.ts"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("files are split into edited by the builder, changed by others or Bash, and unchanged", () => {
  const result = attributeFiles(["a.ts", "b.ts", "c.ts"], { editedByBuilder: new Set(["a.ts"]), changedDuringRun: new Set(["a.ts", "b.ts"]) });
  assert.deepEqual(result, { editedByBuilder: ["a.ts"], changedByOthersOrBash: ["b.ts"], unchangedDuringRun: ["c.ts"] });
  assert.equal(attributeFiles(["a.ts"], { editedByBuilder: new Set() }), undefined, "without git, no attribution is claimed");
});

test("a failure in another agent's file is attributed to it, and the stop is still blocked", async () => {
  const dir = gitProject("theirs.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
  try {
    await runHook(event(dir, { hook_event_name: "UserPromptSubmit", prompt: "edit mine.ts" }), options(dir));
    // The builder edits mine.ts with a file tool; someone else changes theirs.ts in the same working tree.
    writeFileSync(join(dir, "mine.ts"), "export const a = 2;\n");
    await runHook(event(dir, { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(dir, "mine.ts") } }), options(dir));
    writeFileSync(join(dir, "theirs.ts"), "export const b: number = 'x';\n");
    const result = await runHook(event(dir, { hook_event_name: "Stop", stop_hook_active: false }), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.block, "attribution never turns a failing check into a pass");
    assert.match(result.stderr!, /not through your file tools \(Bash, or another agent in this working tree\): theirs\.ts/);
    assert.match(result.stderr!, /None of them were edited by you in this run/);
    assert.match(result.stderr!, /heuristic/);
    assert.match(result.stderr!, /points only at files changed outside your file tools/);
    // The same failure on the next stop lets the builder stop; the run still ends as failed.
    const again = await runHook(event(dir, { hook_event_name: "Stop", stop_hook_active: true }), options(dir));
    assert.equal(again.exitCode, HOOK_EXIT.proceed);
    assert.match(again.record!.reason!, /same result 2 times in a row \(the failure points only at files changed outside/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failure in the builder's own file says so", async () => {
  const dir = gitProject("mine.ts(1,14): error TS2322: broken");
  try {
    await runHook(event(dir, { hook_event_name: "UserPromptSubmit", prompt: "edit mine.ts" }), options(dir));
    writeFileSync(join(dir, "mine.ts"), "export const a: number = 'x';\n");
    await runHook(event(dir, { hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(dir, "mine.ts") } }), options(dir));
    const result = await runHook(event(dir, { hook_event_name: "Stop", stop_hook_active: false }), options(dir));
    assert.equal(result.exitCode, HOOK_EXIT.block);
    assert.match(result.stderr!, /files you edited in this run: mine\.ts/);
    assert.doesNotMatch(result.stderr!, /None of them were edited by you/);
    assert.doesNotMatch(result.stderr!, /points only at files changed outside/, "the builder's own failure gets the usual blocks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("when the output names only unchanged files, the files that did change are named (seen live)", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-attr-"));
  try {
    writeFileSync(join(root, "tsconfig.json"), "{}");
    writeFileSync(join(root, "check.log"), "error: cannot find module scripts/x.mjs\nsee tsconfig.json\n");
    const changes = { editedByBuilder: new Set(["src/mine.ts"]), changedDuringRun: new Set(["src/mine.ts", "package.json", ".notched/claude-code/runs/a.json"]) };
    const text = await describeFailure(root, "check.log", changes);
    assert.match(text!, /files that did not change during this run: tsconfig\.json/);
    assert.match(text!, /During this run these other files changed outside your file tools: package\.json\./);
    assert.doesNotMatch(text!, /\.notched\//, "Notched's own records are not suspects");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("when the output names no project file, the files changed by others are still named", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-attr-"));
  try {
    writeFileSync(join(root, "check.log"), "Error: something broke\n");
    const text = await describeFailure(root, "check.log", { editedByBuilder: new Set(), changedDuringRun: new Set(["package.json"]) });
    assert.match(text!, /Its output names no project file\. During this run these files changed outside your file tools .*: package\.json/);
    assert.equal(await describeFailure(root, "check.log", { editedByBuilder: new Set(), changedDuringRun: new Set() }), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failure is 'others only' when it points only at files the builder did not touch, never when it names the builder's", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-attr-"));
  try {
    mkdirSync(join(root, "src"), { recursive: true });
    for (const file of ["src/theirs.ts", "src/mine.ts", "src/old.ts"]) writeFileSync(join(root, file), "");
    const log = (text: string) => writeFileSync(join(root, "check.log"), text);
    const changes = { editedByBuilder: new Set(["src/mine.ts"]), changedDuringRun: new Set(["src/mine.ts", "src/theirs.ts"]) };
    log("src/theirs.ts(3,1): error TS2304\n");
    assert.equal((await explainFailure(root, "check.log", changes))?.othersOnly, true, "names only another agent's changed file");
    log("src/theirs.ts(3,1): error\nsrc/mine.ts(1,1): error\n");
    assert.equal((await explainFailure(root, "check.log", changes))?.othersOnly, false, "names a file the builder edited");
    log("src/old.ts(1,1): error\n");
    assert.equal((await explainFailure(root, "check.log", changes))?.othersOnly, false, "names only a file nobody changed");
    log("Error: something broke\n");
    assert.equal((await explainFailure(root, "check.log", changes))?.othersOnly, false, "names nothing, and the builder edited files");
    assert.equal((await explainFailure(root, "check.log", { editedByBuilder: new Set(), changedDuringRun: new Set(["src/theirs.ts"]) }))?.othersOnly, true, "names nothing, and the builder edited nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the command a package script echoes is not a file the failure is about", () => {
  const root = mkdtempSync(join(tmpdir(), "notched-attr-"));
  try {
    mkdirSync(join(root, "scripts"));
    for (const file of ["scripts/check.mjs", "tsconfig.json", "a.ts"]) writeFileSync(join(root, file), "");
    assert.deepEqual(filesInOutput("$ node scripts/check.mjs && tsc -p tsconfig.json\na.ts(1,1): error TS1\n", root), ["a.ts"], "pnpm, yarn and bun");
    assert.deepEqual(filesInOutput("\n> demo@1.0.0 test\n> node scripts/check.mjs\n\na.ts(1,1): error TS1\n", root), ["a.ts"], "npm");
    assert.deepEqual(filesInOutput("Error in scripts/check.mjs\n> 12 | import './a.ts'\n", root), ["scripts/check.mjs", "a.ts"], "a real error and a code frame still count");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a builder that edited no project file is not held for a failure in files nobody changed; one that edited any still is", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-attr-"));
  try {
    writeFileSync(join(root, "old.ts"), "");
    writeFileSync(join(root, "check.log"), "old.ts(1,1): error\n");
    const others = (edited: string[], changed: string[]) => explainFailure(root, "check.log", { editedByBuilder: new Set(edited), changedDuringRun: new Set(changed) }).then((found) => found?.othersOnly);
    assert.equal(await others([], ["theirs.ts"]), true);
    assert.equal(await others([".notched/claude-code/reports/a.json", "C:/Users/me/notes.md", "/tmp/x.ts", "../other/y.ts"], ["theirs.ts"]), true, "its run report and files outside the project are not project edits");
    assert.equal(await others(["README.md"], ["README.md", "theirs.ts"]), false, "any project edit could be the cause");
    assert.equal(await others([], [".notched/claude-code/runs/a.json"]), false, "nothing else changed either, so nothing points at others");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an agent that edited nothing is told once about a failure it did not cause, may then stop, and the run is never a pass", async () => {
  const dir = gitProject("$ node mine.ts\ntheirs.ts is stale, see mine.ts");
  try {
    await runHook(event(dir, { hook_event_name: "UserPromptSubmit", prompt: "what now?" }), options(dir));
    writeFileSync(join(dir, "package.json"), "{}\n"); // another agent, or Bash
    const first = await runHook(event(dir, { hook_event_name: "Stop" }), options(dir));
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr ?? "", /most likely by another agent/);
    const second = await runHook(event(dir, { hook_event_name: "Stop", stop_hook_active: true }), options(dir));
    assert.equal(second.exitCode, HOOK_EXIT.proceed);
    assert.equal(second.record?.gateVerdict, "FAIL");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
