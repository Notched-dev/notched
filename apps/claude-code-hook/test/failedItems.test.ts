import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runHook } from "@notched/adapter-claude-code";
import { failedItems } from "../src/failedItems.js";
import { createCoreStopGate } from "../src/gate.js";

// One line as each tool prints it, with ordinary lines around it.
const PRINTED: Record<string, string> = {
  "node:test": "✖ adds two numbers",
  TAP: "not ok 3 - adds two numbers",
  pytest: "FAILED tests/test_sum.py::test_adds - assert 3 == 4",
  Jest: "● sum › adds two numbers",
  Vitest: "FAIL  test/sum.test.ts > adds two numbers",
  "go test": "--- FAIL: TestAdds (0.00s)",
  "cargo test": "test sum::adds ... FAILED",
  tsc: "src/sum.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
  "tsc --pretty": "src/sum.ts:3:7 - error TS2322: Type 'string' is not assignable to type 'number'.",
  rustc: "error[E0308]: mismatched types",
};
const NOISE = Array.from({ length: 12 }, (_, n) => `✔ passing test ${n} (1.2ms)`).join("\n");

test("what failed is read from each tool's own output, once, and passing output names nothing", () => {
  for (const [tool, line] of Object.entries(PRINTED)) {
    const found = failedItems(`$ run it\n${NOISE}\n\u001b[31m${line}\u001b[39m\nℹ fail 1\n\n✖ failing tests:\n\n${line}\n`);
    assert.deepEqual(found.items.map((item) => item.replace(/ \(0\.00s\)$/, "")), [line.replace(/ \(0\.00s\)$/, "")], tool);
  }
  assert.deepEqual(failedItems("✖ adds (1.5ms)\n✖ adds (2.25ms)").items, ["✖ adds"], "a repeat with another duration is the same test");
  assert.deepEqual(failedItems(`${NOISE}\nerrors: 0, failed: 0`).items, []);
});

test("many failures are cut to five and counted; long lines are shortened", () => {
  const found = failedItems(Array.from({ length: 8 }, (_, n) => `✖ test ${n} ${"x".repeat(400)}`).join("\n"));
  assert.equal(found.items.length, 5);
  assert.equal(found.more, 3);
  assert.ok(found.items.every((item) => item.length <= 200));
});

test("a few lines of output are the reason; a long output nobody recognises names nothing", () => {
  assert.deepEqual(failedItems("$ node build.mjs && tsc\n\nThe bundle is stale. Run the build first.\n[ELIFECYCLE] Command failed with exit code 1.\n").items, ["The bundle is stale. Run the build first."]);
  assert.deepEqual(failedItems(Array.from({ length: 30 }, (_, n) => `step ${n}`).join("\n")).items, []);
  assert.deepEqual(failedItems("").items, []);
});

test("the block tells the agent what failed, not only where the log is", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-failed-"));
  try {
    const script = "for (let n = 0; n < 20; n++) console.log('ok', n); console.log('\u2716 adds two numbers (3.1ms)'); process.exit(1)";
    writeFileSync(join(root, "notched.config.json"), JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "test", command: ["node", "-e", script], workingDirectory: ".", timeoutMs: 30000 }] }));
    const settings = { projectRoot: root, stopGate: createCoreStopGate({ gateEveryStop: true }) };
    const event = (name: string, extra: Record<string, unknown>) => JSON.stringify({ session_id: "s", hook_event_name: name, cwd: root, ...extra });
    await runHook(event("UserPromptSubmit", { prompt: "do it" }), settings);
    const blocked = await runHook(event("Stop", { stop_hook_active: false }), settings);
    assert.equal(blocked.record!.gateVerdict, "FAIL");
    assert.match(blocked.stderr!, /failed with exit code 1\. Its output is in \S+\. It says: "✖ adds two numbers"\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a timed-out check says how long it ran and what had failed by then, and still holds the agent", async () => {
  const block = async (printed: string) => {
    const root = mkdtempSync(join(tmpdir(), "notched-timeout-"));
    try {
      const script = `console.log(${JSON.stringify(printed)}); setTimeout(() => {}, 30000)`;
      writeFileSync(join(root, "notched.config.json"), JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "test", command: ["node", "-e", script], workingDirectory: ".", timeoutMs: 1500 }] }));
      const settings = { projectRoot: root, stopGate: createCoreStopGate({ gateEveryStop: true }) };
      const event = (name: string, extra: Record<string, unknown>) => JSON.stringify({ session_id: "s", hook_event_name: name, cwd: root, ...extra });
      await runHook(event("UserPromptSubmit", { prompt: "do it" }), settings);
      return await runHook(event("Stop", { stop_hook_active: false }), settings);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const [failing, passing] = await Promise.all([block("\u2716 adds two numbers (3.1ms)"), block("\u2714 adds two numbers (3.1ms)")]);
  for (const result of [failing, passing]) {
    assert.equal(result.record!.gateVerdict, "UNKNOWN");
    assert.match(result.stderr!, /\(timeout\)\..* Notched stopped it after \d+ s, before it finished: neither a failure nor a pass\./);
  }
  assert.match(failing.stderr!, /It had already printed: "✖ adds two numbers"\./);
  assert.match(passing.stderr!, /Notched saw no failure in its output up to then\./);
});
