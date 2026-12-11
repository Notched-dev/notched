import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changedPathsBetween, workingTreeFingerprint } from "../src/tree.js";

function repo(gitignoreNotched: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "notched-tree-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir, windowsHide: true, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(dir, "a.ts"), "1\n");
  if (gitignoreNotched) writeFileSync(join(dir, ".gitignore"), ".notched/\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  mkdirSync(join(dir, ".notched"), { recursive: true });
  return dir;
}

for (const ignored of [true, false]) {
  test(`the fingerprint works and ignores .notched/ when .notched/ is ${ignored ? "" : "not "}gitignored`, async () => {
    const dir = repo(ignored);
    try {
      const state = join(dir, ".notched", "claude-code");
      const start = await workingTreeFingerprint(dir, state);
      assert.match(start ?? "", /^git-tree:[0-9a-f]{40,64}$/, "a fingerprint must be computed");
      writeFileSync(join(dir, ".notched", "evidence.log"), "notched's own state");
      assert.equal(await workingTreeFingerprint(dir, state), start, "Notched's own files do not count as a change");
      writeFileSync(join(dir, "a.ts"), "2\n");
      writeFileSync(join(dir, "b.ts"), "new\n");
      const stop = await workingTreeFingerprint(dir, state);
      assert.notEqual(stop, start);
      assert.deepEqual((await changedPathsBetween(dir, start!, stop!))?.sort(), ["a.ts", "b.ts"]);
      assert.deepEqual(await changedPathsBetween(dir, start!, start!), []);
      assert.equal(await changedPathsBetween(dir, "not-a-tree", stop!), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
