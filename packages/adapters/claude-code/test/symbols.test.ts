import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyChanges, describeSymbolChanges, findDefinitions, parseHunks, symbolChanges } from "../src/symbols.js";
import { workingTreeFingerprint } from "../src/tree.js";

test("definitions: TS functions, arrow consts, classes and methods with their brace ranges; Python by indentation", () => {
  const ts = [
    "export function total(cart) {", "  if (cart) {", "    return 1;", "  }", "}",
    "const parse = (code: string) => {", "  return code;", "};",
    "class Cart {", "  add(item) {", "    this.items.push(item);", "  }", "  if (x) {", "  }", "}",
    "export type Code = string;",
  ].join("\n");
  assert.deepEqual(findDefinitions("a.ts", ts).map((item) => [item.symbol, item.name, item.startLine, item.endLine]), [
    ["function", "total", 1, 5], ["function", "parse", 6, 8], ["class", "Cart", 9, 15], ["method", "add", 10, 12], ["type", "Code", 16, 16],
  ]);
  const py = ["class Cart:", "    def add(self, item):", "        self.items.append(item)", "", "    def total(self):", "        return 0", "def free():", "    pass"].join("\n");
  assert.deepEqual(findDefinitions("a.py", py).map((item) => [item.name, item.startLine, item.endLine]), [["Cart", 1, 6], ["add", 2, 3], ["total", 5, 6], ["free", 7, 8]]);
  assert.deepEqual(findDefinitions("README.md", "function x() {}"), [], "unknown languages give nothing");
});

test("changes: the innermost symbol around a changed line is changed; new ones added; gone ones removed", () => {
  const oldText = ["function a() {", "  return 1;", "}", "function gone() {", "  return 2;", "}"].join("\n");
  const newText = ["function a() {", "  return 3;", "}", "function fresh() {", "  return 2;", "}"].join("\n");
  const diff = ["diff --git a/x.js b/x.js", "--- a/x.js", "+++ b/x.js", "@@ -2 +2 @@", "-  return 1;", "+  return 3;", "@@ -4 +4 @@", "-function gone() {", "+function fresh() {"].join("\n");
  const [hunks] = parseHunks(diff);
  assert.deepEqual(hunks, { oldPath: "x.js", newPath: "x.js", oldLines: [2, 4], newLines: [2, 4] });
  assert.deepEqual(classifyChanges([{ hunks: hunks!, oldText, newText }]).map((item) => [item.kind, item.name]), [["changed", "a"], ["added", "fresh"], ["removed", "gone"]]);
});

test("in a real repository: a changed function lists its callers elsewhere, a removed one where it is still named", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-symbols-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, windowsHide: true, stdio: "ignore" });
    git("init", "-q");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "cart.js"), "export function total(cart) {\n  return cart.sum;\n}\n\nexport function applyCode(cart, code) {\n  return cart;\n}\n");
    writeFileSync(join(dir, "src", "checkout.js"), "import { total, applyCode } from './cart.js';\nconst due = total(cart);\napplyCode(cart, 'X');\n");
    writeFileSync(join(dir, ".gitignore"), ".notched/\n");
    git("add", "-A");
    git("commit", "-q", "-m", "init");
    const state = join(dir, ".notched", "claude-code");
    mkdirSync(state, { recursive: true });
    const start = (await workingTreeFingerprint(dir, state))!;
    writeFileSync(join(dir, "src", "cart.js"), "export function total(cart, codes) {\n  return cart.sum - codes.length;\n}\n");
    const now = (await workingTreeFingerprint(dir, state))!;
    const changes = (await symbolChanges(dir, start, now, { timeoutMs: 60_000 }))!; // what it finds, not how fast
    const byName = Object.fromEntries(changes.map((item) => [item.name, item]));
    assert.equal(byName.applyCode?.kind, "removed");
    assert.deepEqual(byName.applyCode?.uses.map((use) => `${use.path}:${use.line}`), ["src/checkout.js:1", "src/checkout.js:3"]);
    assert.equal(byName.total?.kind, "changed");
    assert.deepEqual(byName.total?.uses.map((use) => `${use.path}:${use.line}`), ["src/checkout.js:1", "src/checkout.js:2"], "its own definition is not a use");
    const text = describeSymbolChanges(changes);
    assert.match(text, /removed function applyCode \(src\/cart\.js, was lines 5-7\); still named at:\n {4}src\/checkout\.js:1:/);
    // Out of time: it cannot tell, or says it did not search; never "named nowhere else".
    const late = await symbolChanges(dir, start, now, { timeoutMs: -1 });
    assert.ok(late === undefined || (late.length > 0 && late.every((item) => item.notSearched)), JSON.stringify(late));
    if (late) assert.doesNotMatch(describeSymbolChanges(late), /nowhere else/);
    // The same when git was in time but this process was too busy to read it before the limit.
    const busy = symbolChanges(dir, start, now, { timeoutMs: -1 });
    for (const until = Date.now() + 1_500; Date.now() < until; );
    assert.equal(await busy, undefined, "cut-off output is not 'nothing changed'");
    assert.deepEqual(await symbolChanges(dir, now, now), []);
    assert.equal(await symbolChanges(dir, "not-a-tree", now), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("'named nowhere else' is only said after a finished search", () => {
  const item = { kind: "removed" as const, name: "applyCode", symbol: "function" as const, path: "src/cart.js", startLine: 5, endLine: 7, uses: [], moreUses: false };
  assert.match(describeSymbolChanges([item]), /named nowhere else/);
  assert.match(describeSymbolChanges([{ ...item, notSearched: true }]), /not searched/);
  assert.doesNotMatch(describeSymbolChanges([{ ...item, notSearched: true }]), /nowhere else/);
});
