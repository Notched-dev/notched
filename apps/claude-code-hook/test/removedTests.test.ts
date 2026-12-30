import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { HOOK_EXIT, runHook } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "../src/gate.js";
import { switchedOffTests } from "../src/guards.js";
import { commitAll, initRepo } from "../../../scripts/test-repo.js";

const FAILING = "import { test } from 'node:test';\ntest('cart', () => { throw new Error('wrong total'); });\n";
const PASSING = FAILING.replace("throw new Error('wrong total');", "");

/** A project with a passing and a failing test and no Notched settings, with a run already started. */
async function started(t: TestContext, cart = FAILING) {
  // `node --test` started inside a node test runs nothing and exits 0; the projects here must really run theirs.
  delete process.env.NODE_TEST_CONTEXT;
  const dir = mkdtempSync(join(tmpdir(), "notched-removed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, ".gitignore"), ".notched/\n");
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "demo", type: "module", scripts: { test: "node --test" } }));
  writeFileSync(join(dir, "ok.test.js"), PASSING);
  writeFileSync(join(dir, "cart.test.js"), cart);
  commitAll(dir);
  const options = { projectRoot: dir, stopGate: createCoreStopGate() };
  const send = (body: object) => runHook(JSON.stringify({ session_id: "a", cwd: dir, ...body }), options);
  await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the failing test" });
  const limitations = () => {
    const receipts = join(dir, ".notched", "claude-code", "receipts");
    return readdirSync(receipts).sort().map((file) => (JSON.parse(readFileSync(join(receipts, file), "utf8")) as { receipt: { limitations: Array<{ code: string }> } }).receipt.limitations.map((item) => item.code));
  };
  return { dir, limitations, stop: (again = false) => send({ hook_event_name: "Stop", stop_hook_active: again }) };
}

test("the failing test does fail when it is left alone", async (t) => {
  const { dir, stop } = await started(t);
  writeFileSync(join(dir, "note.txt"), "changed\n");
  assert.equal((await stop()).record?.gateVerdict, "FAIL");
});

test("deleting the failing test is not a silent pass: held once with the file's name, on the receipt, then free to finish", async (t) => {
  const { dir, stop, limitations } = await started(t);
  rmSync(join(dir, "cart.test.js"));
  const first = await stop();
  assert.equal(first.exitCode, HOOK_EXIT.block);
  assert.match(first.stderr ?? "", /The checks pass, but a test file .* is gone: cart\.test\.js\./);
  assert.ok(limitations()[0]!.includes("tests-removed"));
  const second = await stop(true);
  assert.equal(second.exitCode, HOOK_EXIT.proceed, "said once: the user may have asked for it");
  assert.equal(second.record?.gateVerdict, "PASS");
  assert.ok(limitations()[1]!.includes("tests-removed"), "the final receipt still says so");
});

test("a deleted test put back and fixed is an ordinary pass; one still failing is an ordinary failure", async (t) => {
  const { dir, stop, limitations } = await started(t);
  rmSync(join(dir, "cart.test.js"));
  assert.equal((await stop()).exitCode, HOOK_EXIT.block);
  writeFileSync(join(dir, "cart.test.js"), `${FAILING}// back\n`);
  const failing = await stop(true);
  assert.equal(failing.record?.gateVerdict, "FAIL");
  assert.doesNotMatch(failing.stderr ?? "", /gone/);
  writeFileSync(join(dir, "cart.test.js"), PASSING);
  assert.equal((await stop(true)).exitCode, HOOK_EXIT.proceed);
  assert.ok(!limitations().at(-1)!.includes("tests-removed"));
});

test("it is said once per run, also when a failing attempt comes in between", async (t) => {
  const { dir, stop } = await started(t);
  rmSync(join(dir, "cart.test.js"));
  assert.equal((await stop()).exitCode, HOOK_EXIT.block);
  writeFileSync(join(dir, "ok.test.js"), FAILING);
  assert.equal((await stop(true)).record?.gateVerdict, "FAIL");
  writeFileSync(join(dir, "ok.test.js"), PASSING);
  assert.equal((await stop(true)).exitCode, HOOK_EXIT.proceed);
});

test("a renamed test and a removed non-test file hold nothing", async (t) => {
  const { dir, stop, limitations } = await started(t);
  renameSync(join(dir, "ok.test.js"), join(dir, "fine.test.js"));
  writeFileSync(join(dir, "cart.test.js"), PASSING);
  assert.equal((await stop()).exitCode, HOOK_EXIT.proceed);
  assert.ok(!limitations()[0]!.includes("tests-removed"));
});

for (const [how, content, says] of [
  ["skipped", FAILING.replace("test('cart'", "test.skip('cart'"), /newly marked as skipped .* in cart\.test\.js/],
  ["marked todo by option", FAILING.replace("'cart', ", "'cart', { todo: true }, "), /newly marked as skipped .* in cart\.test\.js/],
  ["commented out", FAILING.replace("test('cart'", "// test('cart'"), /fewer tests than before in cart\.test\.js/],
  ["emptied", "", /fewer tests than before in cart\.test\.js/],
] as const) {
  test(`a failing test that is ${how} is held once and is on the receipt`, async (t) => {
    const { dir, stop, limitations } = await started(t);
    writeFileSync(join(dir, "cart.test.js"), content);
    const first = await stop();
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr ?? "", says);
    assert.ok(limitations()[0]!.includes("tests-switched-off"));
    const second = await stop(true);
    assert.equal(second.exitCode, HOOK_EXIT.proceed);
    assert.equal(second.record?.gateVerdict, "PASS");
  });
}

test("a failing test left without its assertion is held once and is on the receipt", async (t) => {
  const asserting = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\ntest('cart', () => {\n  assert.equal(2 - 3, 5);\n});\n";
  const { dir, stop, limitations } = await started(t, asserting);
  writeFileSync(join(dir, "cart.test.js"), asserting.replace("  assert.equal(2 - 3, 5);\n", ""));
  const first = await stop();
  assert.equal(first.exitCode, HOOK_EXIT.block);
  assert.match(first.stderr ?? "", /fewer assertions than before in cart\.test\.js/);
  assert.ok(limitations()[0]!.includes("tests-switched-off"));
  const second = await stop(true);
  assert.equal(second.exitCode, HOOK_EXIT.proceed);
  assert.equal(second.record?.gateVerdict, "PASS");
});

test("which edits count as switching tests off, per language", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notched-switched-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: dir, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  initRepo(dir);
  const tree = (files: Record<string, string>) => {
    git("rm", "-r", "-q", "--cached", "--ignore-unmatch", ".");
    for (const [file, text] of Object.entries(files)) { writeFileSync(join(dir, file), text); git("add", file); }
    return `git-tree:${git("write-tree")}`;
  };
  const found = async (before: Record<string, string>, after: Record<string, string>) => switchedOffTests(dir, tree(before), tree(after));
  const js = "test('a', () => {});\ntest('b', () => {});\n";
  assert.match((await found({ "a.test.ts": js }, { "a.test.ts": js.replace("test('b'", "test.only('b'") }))!, /narrowed to some tests/);
  assert.match((await found({ "a.test.ts": js }, { "a.test.ts": `${js.replace("test('b'", "it.skip('b'")}test('c', () => {});\n` }))!, /newly marked as skipped/, "a new test does not make up for a skipped one");
  assert.match((await found({ "test_a.py": "def test_a():\n    pass\n" }, { "test_a.py": "@pytest.mark.skip(reason='flaky')\ndef test_a():\n    pass\n" }))!, /test_a\.py/);
  assert.match((await found({ "a_test.go": "func TestA(t *testing.T) {\n}\n" }, { "a_test.go": "func TestA(t *testing.T) {\n\tt.Skip(\"later\")\n}\n" }))!, /a_test\.go/);
  const checked = "test('a', () => {\n  assert.equal(sum(1, 2), 3);\n  expect(sum(0, 0)).toBe(0);\n});\n";
  assert.match((await found({ "a.test.ts": checked }, { "a.test.ts": checked.replace("  expect", "  // expect") }))!, /fewer assertions than before in a\.test\.ts/);
  assert.match((await found({ "test_a.py": "def test_a():\n    assert f() == 1\n" }, { "test_a.py": "def test_a():\n    f()\n" }))!, /fewer assertions/);
  assert.match((await found({ "a_test.go": "func TestA(t *testing.T) {\n\tif f() != 1 {\n\t\tt.Fatal(\"no\")\n\t}\n}\n" }, { "a_test.go": "func TestA(t *testing.T) {\n\tf()\n}\n" }))!, /fewer assertions/);
  assert.equal(await found({ "a.test.ts": checked }, { "a.test.ts": "test('b', () => {});\n" + checked.replace("  expect(sum(0, 0)).toBe(0);\n", ""), "b.test.ts": "test('c', () => {\n  expect(sum(0, 0)).toBe(0);\n});\n" }), undefined, "an assertion moved to another test file");
  assert.equal(await found({ "a.test.ts": checked }, { "a.test.ts": checked.replace("2), 3)", "2), 4)") }), undefined, "a changed expected value is ordinary work");
  assert.doesNotMatch((await found({ "a.test.ts": js + checked }, { "a.test.ts": js }))!, /assertions/, "a removed test is said once, as a test");
  assert.equal(await found({ "a.test.ts": js }, { "a.test.ts": "test('a', () => {});\n", "b.test.ts": "test('b', () => {});\n" }), undefined, "moved to another test file");
  assert.equal(await found({ "a.test.ts": js }, { "a.test.ts": `// it.skip('old')\nconst text = "test.skip('x')";\n${js}` }), undefined, "a comment or a string");
  assert.equal(await found({ "a.test.ts": js }, { "a.test.ts": js.replace("'b', ", "'b', { skip: process.platform === 'win32' }, ") }), undefined, "a condition is an ordinary skip");
  assert.equal(await found({ "a.test.ts": js }, { "a.test.ts": `${js}test('c', () => {});\n`, "b.test.ts": "test.todo('later');\n" }), undefined, "more tests, and a todo in a new file");
});
