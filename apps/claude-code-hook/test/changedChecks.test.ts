import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { HOOK_EXIT, runHook } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "../src/gate.js";
import { changedCheckFiles, changedChecks } from "../src/guards.js";
import { commitAll, initRepo } from "../../../scripts/test-repo.js";

const pkg = (scripts: Record<string, string>) => JSON.stringify({ name: "demo", type: "module", scripts });
const config = (...checks: Array<[id: string, command: string[], workingDirectory?: string]>) =>
  JSON.stringify({ schemaVersion: "notched.checks/1", checks: checks.map(([id, command, workingDirectory = "."]) => ({ id, command, workingDirectory, timeoutMs: 30_000 })) });

/** A project with a failing test and no Notched settings, with a run already started. */
async function started(t: TestContext) {
  // `node --test` started inside a node test runs nothing and exits 0; the project here must really run its own.
  delete process.env.NODE_TEST_CONTEXT;
  const dir = mkdtempSync(join(tmpdir(), "notched-checks-changed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, ".gitignore"), ".notched/\n");
  writeFileSync(join(dir, "package.json"), pkg({ test: "node --test" }));
  writeFileSync(join(dir, "ok.test.js"), "import { test } from 'node:test';\ntest('ok', () => {});\n");
  writeFileSync(join(dir, "cart.test.js"), "import { test } from 'node:test';\ntest('cart', () => { throw new Error('wrong total'); });\n");
  commitAll(dir);
  const options = { projectRoot: dir, stopGate: createCoreStopGate() };
  const send = (body: object) => runHook(JSON.stringify({ session_id: "a", cwd: dir, ...body }), options);
  await send({ hook_event_name: "UserPromptSubmit", prompt: "fix the failing test" });
  const receipts = () => {
    const folder = join(dir, ".notched", "claude-code", "receipts");
    return readdirSync(folder).sort().map((file) => readFileSync(join(folder, file), "utf8"));
  };
  return { put: (file: string, text: string) => writeFileSync(join(dir, file), text), receipts, stop: (again = false) => send({ hook_event_name: "Stop", stop_hook_active: again }) };
}

const codes = (receipt: string) => (JSON.parse(receipt) as { receipt: { limitations: Array<{ code: string }> } }).receipt.limitations.map((item) => item.code);

test("the failing test does fail when the checks are left alone", async (t) => {
  const { put, stop, receipts } = await started(t);
  put("note.txt", "changed\n");
  assert.equal((await stop()).record?.gateVerdict, "FAIL");
  assert.ok(!codes(receipts()[0]!).includes("checks-changed"));
});

for (const [how, file, text, verdict, says] of [
  ["replaced by one that always passes", "package.json", pkg({ test: "echo sk-secret" }), "PASS", /'test' was "node --test" and is now "echo sk-secret"/],
  ["narrowed to the passing file", "package.json", pkg({ test: "node --test ok.test.js" }), "PASS", /is now "node --test ok\.test\.js"/],
  ["removed", "package.json", pkg({}), "SKIPPED", /'test' was "node --test" and is gone/],
  ["replaced through a new notched.config.json", "notched.config.json", config(["test", ["node", "-e", "0"]]), "PASS", /is now "node -e 0"/],
] as const) {
  test(`a test command that is ${how} is held once and named on the receipt, without its text`, async (t) => {
    const { put, stop, receipts } = await started(t);
    put(file, text);
    const first = await stop();
    assert.equal(first.exitCode, HOOK_EXIT.block);
    assert.match(first.stderr ?? "", new RegExp(`Notched Gate ${verdict}, but one thing first`));
    assert.match(first.stderr ?? "", says);
    const second = await stop(true);
    assert.equal(second.exitCode, HOOK_EXIT.proceed, "said once: the user may have asked for it");
    assert.equal(second.record?.gateVerdict, verdict, "the verdict itself is unchanged");
    for (const receipt of receipts()) {
      assert.ok(codes(receipt).includes("checks-changed"));
      assert.doesNotMatch(receipt, /sk-secret/, "a script's text can hold a token");
    }
  });
}

test("which changes count, by what each check really runs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "notched-checks-tree-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], { cwd: dir, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  initRepo(dir);
  const tree = (files: Record<string, string>) => {
    git("rm", "-r", "-q", "-f", "--cached", "--ignore-unmatch", ".");
    for (const [file, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); git("add", file); }
    return `git-tree:${git("write-tree")}`;
  };
  const names = async (before: Record<string, string>, after: Record<string, string>, folder = dir) => (await changedChecks(folder, tree(before), tree(after))).map((item) => item.name);
  const js = { "package.json": pkg({ test: "vitest run", lint: "eslint ." }) };
  const viaConfig = { ...js, "notched.config.json": config(["unit", ["pnpm", "-s", "test"]]) };

  assert.deepEqual(await names(viaConfig, { ...viaConfig, "package.json": pkg({ test: "true" }) }), ["unit"], "the script behind an unchanged config");
  assert.deepEqual(await names({ "a.txt": "a", ...viaConfig }, { ...viaConfig, "notched.config.json": config(["other", ["node", "x.js"]]) }), ["unit"], "a check dropped from the config");
  assert.deepEqual(await names({ "go.mod": "module x\n" }, { "go.mod": "module x\n", "notched.config.json": config(["ok", ["true"]]) }), ["go-test"], "a new config that leaves out go test");
  const inApp = { "app/package.json": pkg({ test: "jest" }), "package.json": pkg({ test: "root" }) };
  assert.deepEqual(await names({ ...inApp, "notched.config.json": config(["app", ["npm", "run", "test"], "app"]) }, { ...inApp, "app/package.json": pkg({ test: "true" }), "notched.config.json": config(["app", ["npm", "run", "test"], "app"]) }), ["app"], "a check in another folder");
  assert.deepEqual(await names(inApp, { ...inApp, "app/package.json": pkg({ test: "true" }) }, join(dir, "app")), ["test"], "a project that is a folder of a repository");

  const files = (before: Record<string, string>, after: Record<string, string>) => { const start = tree(before); return changedCheckFiles(dir, start, tree(after)); };
  const scripted = { "package.json": pkg({ test: "node ./scripts/run.mjs && tsc -p tsconfig.json" }), "scripts/run.mjs": "run()", "tsconfig.json": "{}", "src/a.ts": "1" };
  assert.deepEqual(await files(scripted, { ...scripted, "scripts/run.mjs": "process.exit(0)" }), ["scripts/run.mjs"], "the script a command names");
  assert.deepEqual(await files(js, { ...js, "vitest.config.ts": "exclude" }), ["vitest.config.ts"], "a test runner's settings");
  assert.deepEqual(await files(scripted, { ...scripted, "tsconfig.json": "{ }", "src/a.ts": "2", "scripts/other.mjs": "x" }), [], "tsconfig, code and other scripts");
  assert.deepEqual(await files({ "a.txt": "a" }, { "vitest.config.ts": "x", ...js }), [], "a project that had no checks yet");

  assert.deepEqual(await names(js, viaConfig), [], "a new config that runs the same script");
  assert.deepEqual(await names(js, { "package.json": pkg({ test: "vitest run", lint: "true", typecheck: "tsc" }) }), [], "another script changed, a check added");
  assert.deepEqual(await names({ "a.txt": "a" }, js), [], "a first test command");
  assert.deepEqual(await names({ "package.json": pkg({ test: "echo \"Error: no test specified\" && exit 1" }) }, js), [], "npm's placeholder replaced");
  assert.deepEqual(await names(inApp, { ...inApp, "package.json": pkg({ test: "true" }) }, join(dir, "app")), [], "the root's script is not this folder's check");
});
