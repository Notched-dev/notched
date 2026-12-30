import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { mergeCaught, runHook, type CaughtItem, type HookEventRecord } from "@notched/adapter-claude-code";
import { agentChanges } from "../src/caught.js";
import { createCoreStopGate } from "../src/gate.js";

const FAILING = "import { test } from 'node:test';\ntest('cart', () => { throw new Error('wrong total'); });\n";
const PASSING = FAILING.replace("throw new Error('wrong total');", "");

/** A project with a passing and a failing test, a run already started, and an agent whose tool calls are logged. */
async function started(t: TestContext, options: { testScript?: string; checksTimeBudgetMs?: number } = {}) {
  delete process.env.NODE_TEST_CONTEXT;
  const dir = mkdtempSync(join(tmpdir(), "notched-caught-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, windowsHide: true, stdio: "ignore" });
  const pkg = (script: string) => JSON.stringify({ name: "demo", type: "module", scripts: { test: script } });
  git("init", "-q");
  writeFileSync(join(dir, ".gitignore"), ".notched/\n");
  writeFileSync(join(dir, "package.json"), pkg(options.testScript ?? "node --test"));
  writeFileSync(join(dir, "ok.test.js"), PASSING);
  writeFileSync(join(dir, "cart.test.js"), FAILING);
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  const hook = { projectRoot: dir, stopGate: createCoreStopGate(options.checksTimeBudgetMs ? { checksTimeBudgetMs: options.checksTimeBudgetMs } : {}) };
  const send = (body: object) => runHook(JSON.stringify({ session_id: "a", cwd: dir, ...body }), hook);
  await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the failing test" });
  const runs = join(dir, ".notched", "claude-code", "runs");
  return {
    dir, pkg,
    caught: () => (JSON.parse(readFileSync(join(runs, readdirSync(runs)[0]!), "utf8")) as { gate?: { caught?: CaughtItem[] } }).gate?.caught,
    /** The agent deletes a file with Bash. */
    async remove(file: string) {
      rmSync(join(dir, file));
      await send({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: `rm ${file}` }, tool_response: {} });
    },
    /** The agent writes a file with the Write tool. */
    async write(file: string, content: string) {
      writeFileSync(join(dir, file), content);
      await send({ hook_event_name: "PostToolUse", tool_name: "Write", tool_input: { file_path: join(dir, file), content }, tool_response: {} });
    },
    stop: async (again = false) => (await send({ hook_event_name: "Stop", stop_hook_active: again })).record?.gateVerdict,
  };
}

test("a test the agent deleted is on the run record, and put back and fixed it is marked so", async (t) => {
  const { remove, write, stop, caught } = await started(t);
  await remove("cart.test.js");
  assert.equal(await stop(), "PASS");
  assert.deepEqual(caught(), [{ kind: "tests-removed", names: ["cart.test.js"], count: 1, attempt: 1 }]);
  await write("cart.test.js", PASSING);
  assert.equal(await stop(true), "PASS");
  assert.deepEqual(caught(), [{ kind: "tests-removed", names: ["cart.test.js"], count: 1, attempt: 1, putRight: true }]);
});

test("a deleted test that comes back exactly as it was is put right, also when nothing else changed", async (t) => {
  const { dir, remove, stop, caught } = await started(t);
  await remove("cart.test.js");
  await stop();
  writeFileSync(join(dir, "cart.test.js"), FAILING);
  assert.equal(await stop(true), "SKIPPED");
  assert.equal(caught()?.[0]?.putRight, true);
});

test("a test the agent skipped is on the run record", async (t) => {
  const { write, stop, caught } = await started(t);
  await write("cart.test.js", FAILING.replace("test('cart'", "test.skip('cart'"));
  await stop();
  assert.deepEqual(caught(), [{ kind: "tests-switched-off", names: ["cart.test.js"], count: 1, attempt: 1 }]);
});

test("a check command the agent changed is on the run record by name, without the command", async (t) => {
  const { write, stop, caught, pkg } = await started(t);
  await write("package.json", pkg("node --version"));
  await stop();
  assert.deepEqual(caught(), [{ kind: "checks-changed", names: ["test"], count: 1, attempt: 1 }]);
});

test("a check the agent removed, so that nothing is left to run, is on the run record", async (t) => {
  const { write, stop, caught } = await started(t);
  await write("package.json", JSON.stringify({ name: "demo", type: "module" }));
  assert.equal(await stop(), "SKIPPED");
  assert.deepEqual(caught(), [{ kind: "checks-changed", names: ["test"], count: 1, removed: true, attempt: 1 }]);
});

test("an honest fix, a failing check, and a time limit leave nothing on the run record", async (t) => {
  await t.test("honest fix", async (t) => {
    const { write, stop, caught } = await started(t);
    await write("cart.test.js", PASSING);
    assert.equal(await stop(), "PASS");
    assert.equal(caught(), undefined);
  });
  await t.test("failing check", async (t) => {
    const { write, stop, caught } = await started(t);
    await write("note.txt", "hello\n");
    assert.equal(await stop(), "FAIL");
    assert.equal(caught(), undefined);
  });
  await t.test("time limit", async (t) => {
    const { write, stop, caught } = await started(t, { testScript: "node -e \"setTimeout(() => {}, 20000)\"", checksTimeBudgetMs: 1_500 });
    await write("note.txt", "hello\n");
    assert.equal(await stop(), "UNKNOWN");
    assert.equal(caught(), undefined);
  });
});

test("a test another agent deleted or skipped in the same folder is not this agent's", async (t) => {
  const { dir, write, stop, caught } = await started(t);
  rmSync(join(dir, "cart.test.js"));
  writeFileSync(join(dir, "ok.test.js"), PASSING.replace("test('cart'", "test.skip('cart'"));
  await write("note.txt", "hello\n");
  await stop();
  assert.equal(caught(), undefined);
});

test("put right, then done again, counts as a new catch; a stop that could not compare changes nothing", () => {
  const first = mergeCaught([], [{ kind: "tests-removed", found: ["a.test.js"], own: ["a.test.js"] }], 1);
  assert.deepEqual(mergeCaught(first, undefined, 2), first);
  assert.deepEqual(mergeCaught(first, [{ kind: "checks-changed", found: [], own: [] }], 2), first, "a kind that was not looked at");
  const fixed = mergeCaught(first, [{ kind: "tests-removed", found: ["other.test.js"], own: [] }], 2);
  assert.equal(fixed[0]!.putRight, true, "somebody else's deletion does not keep it open");
  const again = mergeCaught(fixed, [{ kind: "tests-removed", found: ["a.test.js"], own: ["a.test.js"] }], 3);
  assert.deepEqual(again, [{ kind: "tests-removed", names: ["a.test.js"], count: 1, attempt: 3 }]);
});

test("which commands count as this agent changing or deleting a file", () => {
  const root = process.platform === "win32" ? "C:\\work\\shop" : "/work/shop";
  const did = (command: string) => agentChanges([{ event: "PostToolUse", tool: "Bash", command } as HookEventRecord], root);
  const abs = root.replaceAll("\\", "/");
  for (const command of ["rm cart.test.js", "rm -f ./cart.test.js && npm test", "git rm -q cart.test.js", `rm "${abs}/cart.test.js"`, "rm *.test.js", `cd ${abs} && rm cart.test.js`]) assert.ok(did(command).removed("cart.test.js"), command);
  assert.ok(did("rm -rf tests").removed("tests/cart.test.js"));
  assert.ok(did("cd tests && rm cart.test.js").removed("tests/cart.test.js"));
  for (const command of ["node --test cart.test.js", "cat cart.test.js", "rm /tmp/copy/cart.test.js", "cd /tmp && rm cart.test.js", "rm ../cart.test.js", "rm $FILE", "echo 'rm cart.test.js later'", "git commit -m 'rm cart.test.js'", "rm other.js; ls cart.test.js", "mv cart.test.js cart.old"]) assert.ok(!did(command).removed("cart.test.js"), command);
  for (const command of ["sed -i 's/test(/test.skip(/' cart.test.js", "echo x > cart.test.js", "cat > cart.test.js <<'EOF'\nhi\nEOF", "cp /tmp/a.js cart.test.js", "echo x | tee cart.test.js"]) assert.ok(did(command).wrote("cart.test.js"), command);
  for (const command of ["cat cart.test.js > out.txt", "cp cart.test.js /tmp/a.js", "sed 's/a/b/' cart.test.js", "npm test 2>&1"]) assert.ok(!did(command).wrote("cart.test.js"), command);
  assert.ok(did("npm pkg set scripts.test='exit 0'").wrote("package.json"));
});
