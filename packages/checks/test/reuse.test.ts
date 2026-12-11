import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isObservedRun } from "../src/brand.js";
import type { ProjectCheck } from "../src/config.js";
import { runProjectChecks } from "../src/runner.js";

test("a PASS on an identical working tree is reused, not run again; another tree, a failure or a changed log runs again", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-reuse-"));
  try {
    const counter = join(root, "count.txt");
    await writeFile(counter, "");
    const counting = (id: string, exit: number): ProjectCheck => ({
      id, command: [process.execPath, "-e", `require("fs").appendFileSync(${JSON.stringify(counter)}, "${id} "); console.log("ok"); process.exit(${exit})`],
      workingDirectory: root, timeoutMs: 30000, supportsRequirements: ["req"],
    });
    const store = join(root, ".notched", "claude-code", "check-passes.json");
    const checks = [counting("tests", 0), counting("lint", 1)];
    const ran = () => readFile(counter, "utf8");

    const first = await runProjectChecks(root, checks, { runId: "run-1", reuse: { tree: "git-tree:aaa", store } });
    assert.deepEqual(first.map((item) => item.status), ["PASS", "FAIL"]);
    assert.equal(await ran(), "tests lint ");

    const second = await runProjectChecks(root, checks, { runId: "run-2", reuse: { tree: "git-tree:aaa", store } });
    assert.equal(await ran(), "tests lint lint ", "the pass is reused, the failure runs again");
    const reused = second[0]!;
    assert.deepEqual(reused.reusedFrom, { run: "run-1", tree: "git-tree:aaa" });
    assert.equal(reused.status, "PASS");
    assert.equal(reused.durationMs, 0);
    assert.equal(reused.evidenceRef, first[0]!.evidenceRef, "the earlier log is the evidence");
    assert.equal(reused.evidenceSha256, first[0]!.evidenceSha256);
    assert.deepEqual(reused.supportsRequirements, ["req"]);
    assert.ok(isObservedRun(reused), "still Notched's own result, which receipts accept");

    await runProjectChecks(root, checks, { runId: "run-3", reuse: { tree: "git-tree:bbb", store } });
    assert.equal(await ran(), "tests lint lint tests lint ", "another tree runs everything");

    await writeFile(join(root, first[0]!.evidenceRef), "tampered");
    await rm(join(root, ".notched", "evidence", "run-3"), { recursive: true, force: true });
    await runProjectChecks(root, checks, { runId: "run-4", reuse: { tree: "git-tree:aaa", store } });
    assert.equal(await ran(), "tests lint lint tests lint tests lint ", "a log that changed is not reused");

    await runProjectChecks(root, checks, { runId: "run-5" });
    assert.equal(await ran(), "tests lint lint tests lint tests lint tests lint ", "without reuse, everything runs");
    await runProjectChecks(root, [{ ...checks[0]!, command: [...checks[0]!.command, "other"] }], { runId: "run-6", reuse: { tree: "git-tree:aaa", store } });
    assert.match(await ran(), /tests lint tests $/, "another command runs again");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
