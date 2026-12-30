import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { canSeeChanges, changedPathsBetween, fingerprintLimit, reviewDiff, runHook, RunStore, workingTreeFingerprint } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "../src/gate.js";
import { initRepo } from "../../../scripts/test-repo.js";

// Projects without git in the top folder: a change made through a command must still lead to a check.
async function project(files: Record<string, string>, repository: string | undefined, fn: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "notched-nogit-"));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    if (repository) initRepo(join(root, repository));
    await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const CONFIG = JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "test", command: ["node", "-e", "process.exit(0)"], workingDirectory: ".", timeoutMs: 30000 }] });
const fingerprint = (root: string) => workingTreeFingerprint(root, join(root, ".notched", "claude-code"));

/** A prompt, an optional change made outside the file tools, and a stop. */
async function run(root: string, change?: () => void) {
  const settings = { projectRoot: root, stopGate: createCoreStopGate({}) };
  const event = (name: string, extra: Record<string, unknown>) => JSON.stringify({ session_id: "s", hook_event_name: name, cwd: root, ...extra });
  await runHook(event("UserPromptSubmit", { prompt: "do it" }), settings);
  change?.();
  return (await runHook(event("Stop", { stop_hook_active: false }), settings)).record!.gateVerdict;
}

test("one repository a folder down is used, and only that folder is seen", () =>
  project({ "notched.config.json": CONFIG, "repo/a.py": "x = 1\n", "notes.txt": "n\n" }, "repo", async (root) => {
    assert.equal(await run(root), "SKIPPED", "nothing changed");
    assert.equal(await run(root, () => writeFileSync(join(root, "repo", "a.py"), "x = 2\n")), "PASS");
    const before = await fingerprint(root);
    writeFileSync(join(root, "repo", "b.py"), "y = 1\n");
    assert.deepEqual(await changedPathsBetween(root, before!, (await fingerprint(root))!), ["repo/b.py"]);
    assert.match(fingerprintLimit(before)!, /only changes there were compared/);
    const now = (await fingerprint(root))!;
    writeFileSync(join(root, "notes.txt"), "changed outside the repository\n");
    assert.equal(await changedPathsBetween(root, now, (await fingerprint(root))!), undefined, "not seen is not the same as unchanged");
  }));

test("without any git, files' sizes and times show whether something changed", () =>
  project({ "notched.config.json": CONFIG, "business/app.py": "x = 1\n" }, undefined, async (root) => {
    assert.equal(await run(root), "SKIPPED", "nothing changed");
    assert.equal(await run(root, () => writeFileSync(join(root, "business", "app.py"), "x = 22\n")), "PASS");
    assert.equal(await run(root, () => writeFileSync(join(root, "business", "new.py"), "y = 1\n")), "PASS");
    assert.equal(await run(root, () => {
      mkdirSync(join(root, "business", "__pycache__"), { recursive: true });
      writeFileSync(join(root, "business", "__pycache__", "app.pyc"), "compiled");
    }), "SKIPPED", "what a tool makes is not a change to the project");
    assert.match(fingerprintLimit(await fingerprint(root))!, /could not use git here/);
  }));

test("a folder with too many files gets no fingerprint rather than a partial one", () =>
  project({ "a.txt": "a" }, undefined, async (root) => {
    mkdirSync(join(root, "many"));
    for (let index = 0; index < 10_001; index += 1) writeFileSync(join(root, "many", `${index}.txt`), "");
    assert.equal(await fingerprint(root), undefined);
    // Nobody was told, for 53 runs in a real project: the receipt has to say it, and only then.
    const limitations = async (id: string) => {
      const settings = { projectRoot: root, stopGate: createCoreStopGate({ gateEveryStop: true }) };
      const event = (name: string, extra: Record<string, unknown>) => JSON.stringify({ session_id: id, hook_event_name: name, cwd: root, ...extra });
      await runHook(event("UserPromptSubmit", { prompt: "do it" }), settings);
      const runId = (await runHook(event("Stop", { stop_hook_active: false }), settings)).record!.runId!;
      const path = (await new RunStore(join(root, ".notched", "claude-code")).loadRun(runId))!.gate!.receiptPath!;
      return (JSON.parse(readFileSync(join(root, path), "utf8")) as { receipt: { limitations: Array<{ code: string }> } }).receipt.limitations.map((item) => item.code);
    };
    writeFileSync(join(root, "notched.config.json"), CONFIG);
    assert.equal(await canSeeChanges(root), false);
    assert.ok((await limitations("many")).includes("changes-not-seen"));
    rmSync(join(root, "many"), { recursive: true });
    assert.equal(await canSeeChanges(root), true);
    assert.ok(!(await limitations("few")).includes("changes-not-seen"));
  }));

test("without git, a local Postgres database is not project work and does not hide the files that are", () => {
  const files: Record<string, string> = { "app.py": "x = 1\n", "half/PG_VERSION": "16\n", "half/base/1": "a" };
  for (const name of ["PG_VERSION", "global/1", "pg_wal/1"]) files[`.localdb/${name}`] = "a";
  // More files than Notched will watch: before, this alone meant no change anywhere could be seen.
  for (let n = 0; n < 10_001; n += 1) files[`.localdb/base/1/${n}`] = "";
  return project(files, undefined, async (root) => {
    const before = await fingerprint(root);
    assert.match(before ?? "none", /^files:/);
    writeFileSync(join(root, ".localdb", "global", "1"), "changed by the database itself");
    assert.equal(await fingerprint(root), before);
    writeFileSync(join(root, "app.py"), "x = 22\n");
    writeFileSync(join(root, "half", "base", "1"), "changed");
    const after = (await fingerprint(root))!;
    assert.deepEqual(await changedPathsBetween(root, before!, after), ["app.py", "half/base/1"], "a folder that only looks a little like one is still watched");
    assert.match((await reviewDiff(root, before!, after, 20_000))!.diff, /x = 22/);
  });
});

test("without git, a reviewer is shown the changed files as they are now, never ones that look like secrets", () =>
  project({ "app.py": "x = 1\n", "old.py": "gone = 1\n", "same.py": "s = 1\n" }, undefined, async (root) => {
    const before = (await fingerprint(root))!;
    writeFileSync(join(root, "app.py"), "def added():\n    return 22\n");
    writeFileSync(join(root, ".env"), "PASSWORD=hunter2\n");
    writeFileSync(join(root, "client_secret.json"), '{"v":"hunter3"}');
    writeFileSync(join(root, "settings.py"), 'KEY = "sk-or-v1-0123456789abcdef0123456789abcdef"\n');
    rmSync(join(root, "old.py"));
    const after = (await fingerprint(root))!;
    assert.deepEqual(await changedPathsBetween(root, before, after), [".env", "app.py", "client_secret.json", "old.py", "settings.py"]);
    const shown = (await reviewDiff(root, before, after, 20_000))!.diff;
    assert.match(shown, /this is not a diff/);
    assert.match(shown, /=== app\.py ===\ndef added\(\):/);
    assert.match(shown, /=== old\.py ===\n\(removed during the run\)/);
    assert.doesNotMatch(shown, /hunter|0123456789abcdef|same\.py/);
  }));
