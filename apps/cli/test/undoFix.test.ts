import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { judgeNewTests, undoFix } from "../src/undoFix.js";

function project(): { root: string; copy: string; git: (...args: string[]) => string; put: (file: string, text: string) => void; done: () => void } {
  const base = mkdtempSync(join(tmpdir(), "undo-fix-test-"));
  const root = join(base, "project");
  mkdirSync(join(root, "test"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-q");
  return {
    root, copy: join(base, "copy"), git,
    put: (file, text) => writeFileSync(join(root, file), text),
    done: () => rmSync(base, { recursive: true, force: true }),
  };
}

const head = `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport * as cart from "../cart.mjs";\n`;
// A test inside a test run: Node would otherwise report to the parent instead of running the files.
const env = { ...process.env };
delete env.NODE_TEST_CONTEXT;

test("undo the fix: a real test needs the change, a worthless one passes without it, and the project is untouched", async () => {
  const p = project();
  try {
    p.put("cart.mjs", "export const total = (a, b) => a - b;\n");
    p.put("test/cart.test.mjs", `${head}test("old", () => assert.equal(cart.total(0, 0), 0));\n`);
    p.git("add", "."); p.git("commit", "-qm", "start");
    p.put("cart.mjs", "export const total = (a, b) => a + b;\n");
    p.put("test/cart.test.mjs", `${head}test("old", () => assert.equal(cart.total(0, 0), 0));\ntest("adds", () => assert.equal(cart.total(2, 2), 4));\ntest("is a number", () => assert.equal(typeof cart.total(2, 2), "number"));\ntest("broken", () => assert.fail());\n`);
    p.git("add", "."); p.git("commit", "-qm", "fix");
    p.git("clone", "-q", "--shared", p.root, p.copy);
    const found = await undoFix({ copy: p.copy, commit: p.git("rev-parse", "HEAD"), env });
    assert.deepEqual(Object.fromEntries(found.map((item) => [item.name, item.verdict])), { adds: "needs-the-change", "is a number": "passes-without-it", broken: "cannot-tell" });
    assert.equal(found[0]!.file, "test/cart.test.mjs");
    assert.equal(p.git("status", "--porcelain"), "");
    assert.match(readFileSync(join(p.root, "cart.mjs"), "utf8"), /a \+ b/);
  } finally {
    p.done();
  }
});

test("undo the fix: a test file that cannot load without the new code is reported as that, not as a good test", async () => {
  const p = project();
  try {
    p.put("cart.mjs", "export const total = 1;\n");
    p.git("add", "."); p.git("commit", "-qm", "start");
    p.put("tax.mjs", "export const tax = 2;\n");
    p.put("test/tax.test.mjs", `import { test } from "node:test";\nimport { tax } from "../tax.mjs";\ntest("anything", () => { void tax; });\n`);
    p.git("add", "."); p.git("commit", "-qm", "add tax");
    p.git("clone", "-q", "--shared", p.root, p.copy);
    assert.deepEqual((await undoFix({ copy: p.copy, commit: p.git("rev-parse", "HEAD"), env })).map((item) => item.verdict), ["file-did-not-load"]);
  } finally {
    p.done();
  }
});

test("undo the fix: tests that were there before the commit are not judged", () => {
  assert.deepEqual(judgeNewTests(new Map([["a\nold", "pass"]]), new Map([["a\nold", "pass"]]), new Map([["a\nold", "pass"]]), new Set(["a"])), []);
});

test("undo the fix: a test with no result without the change is 'cannot tell', never 'needs the change'", () => {
  assert.deepEqual(judgeNewTests(new Map(), new Map([["a\nnew", "pass"]]), new Map(), new Set(["a"])).map((item) => item.verdict), ["cannot-tell"]);
});
