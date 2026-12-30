// How many git processes one stop starts: each is checked by the virus scanner on Windows.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readTreeFiles, runHook } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "../src/gate.js";
import { commitAll, initRepo } from "../../../scripts/test-repo.js";

function project(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "notched-gitcalls-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "demo");
  mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, windowsHide: true, encoding: "utf8" });
  initRepo(dir);
  return { base, dir, git };
}

/** The arguments of every git process started while `work` runs. */
async function gitCallsDuring(folder: string, work: () => Promise<unknown>): Promise<string[]> {
  mkdirSync(folder);
  const was = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = folder;
  try {
    await work();
  } finally {
    if (was === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = was;
  }
  return readdirSync(folder).map((file) => {
    const start = readFileSync(join(folder, file), "utf8").split("\n").find((line) => line.includes('"event":"start"'))!;
    return (JSON.parse(start) as { argv: string[] }).argv.slice(1).join(" ");
  });
}

async function stopCalls(t: TestContext, testFiles: number): Promise<string[]> {
  delete process.env.NODE_TEST_CONTEXT;
  const { base, dir, git } = project(t);
  const passing = "import { test } from 'node:test';\ntest('a', () => {});\n";
  writeFileSync(join(dir, ".gitignore"), ".notched/\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", type: "module", scripts: { test: "node --test" } }));
  for (let i = 0; i < testFiles; i++) writeFileSync(join(dir, `t${i}.test.js`), passing);
  commitAll(dir);
  const send = (body: object) => runHook(JSON.stringify({ session_id: "a", cwd: dir, ...body }), { projectRoot: dir, stopGate: createCoreStopGate() });
  await send({ hook_event_name: "UserPromptSubmit", prompt: "tidy the tests" });
  for (let i = 0; i < testFiles; i++) writeFileSync(join(dir, `t${i}.test.js`), `${passing}// changed\n`);
  let verdict: string | undefined;
  const calls = await gitCallsDuring(join(base, "trace"), async () => { verdict = (await send({ hook_event_name: "Stop", stop_hook_active: false })).record?.gateVerdict; });
  assert.equal(verdict, "PASS");
  return calls;
}

test("a stop asks git nothing twice, and no more when more files changed", async (t) => {
  const one = await stopCalls(t, 1);
  const many = await stopCalls(t, 12);
  for (const calls of [one, many]) {
    const questions = calls.filter((call) => call !== "cat-file --batch");
    assert.deepEqual(questions, [...new Set(questions)], "the same question was asked twice");
    assert.ok(!calls.some((call) => call.startsWith("cat-file -p") || call.startsWith("show ")), "a file was read with its own process");
  }
  // One batch for what the checks are, one for the changed test files.
  assert.ok(many.length <= one.length + 1, `1 changed file: ${one.length} git processes, 12: ${many.length}`);
});

test("files read together come back as they are, in the order asked", async (t) => {
  const { dir, git } = project(t);
  mkdirSync(join(dir, "sub folder"));
  writeFileSync(join(dir, "sub folder", "a b.txt"), "één\n0123 blob 4\n");
  writeFileSync(join(dir, "empty"), "");
  git("add", "-A");
  const tree = git("write-tree").trim();
  assert.deepEqual(
    await readTreeFiles(dir, [`${tree}:sub folder/a b.txt`, `${tree}:not there`, `${tree}:empty`, `${tree}:sub folder`, `${tree}:sub folder/a b.txt`]),
    ["één\n0123 blob 4\n", undefined, "", undefined, "één\n0123 blob 4\n"],
  );
  assert.deepEqual(await readTreeFiles(join(dir, "sub folder"), [`${tree}:./a b.txt`]), ["één\n0123 blob 4\n"], "./ is from the folder asked in");
  await assert.rejects(readTreeFiles(join(dir, "nowhere"), [`${tree}:empty`]));
});
