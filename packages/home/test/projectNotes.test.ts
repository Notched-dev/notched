import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeProjectNotes, identifyProject, normalizeRemote, projectNotesPath, readProjectNotes, recordProjectNotes } from "../src/index.js";

test("remotes are normalised without credentials, protocol or .git", () => {
  assert.equal(normalizeRemote("https://user:token@GitHub.com/Owner/Repo.git"), "github.com/Owner/Repo");
  assert.equal(normalizeRemote("git@github.com:owner/repo.git"), "github.com/owner/repo");
  assert.equal(normalizeRemote("ssh://git@host.example/owner/repo/"), "host.example/owner/repo");
  assert.equal(normalizeRemote("file:///c/repo"), undefined);
  assert.equal(normalizeRemote(""), undefined);
});

test("notes are kept in the machine's home, not the project; a worktree and a clone of the same project share them; old learned notes fade", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-notes-"));
  try {
    const home = join(root, "home");
    const environment = { ...process.env, NOTCHED_HOME: home };
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, windowsHide: true, stdio: "ignore" });
    const main = join(root, "main");
    execFileSync("git", ["init", "-q", main], { windowsHide: true, stdio: "ignore" });
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "worktree", "add", "-q", join(root, "wt"));
    const [a, b] = await Promise.all([identifyProject(main), identifyProject(join(root, "wt"))]);
    assert.equal(a.id, b.id, "worktrees of one clone are one project");
    assert.equal(a.by, "git-common-dir");

    const then = new Date("2026-11-01T00:00:00Z");
    await recordProjectNotes(main, [{ kind: "drift", key: "old", source: "run-0", text: "steered: left src/auth alone" }], { environment, now: then });
    const now = new Date("2026-12-18T00:00:00Z");
    await recordProjectNotes(join(root, "wt"), [{ kind: "check", key: "test", source: "run-1", text: "'test' takes about 4 s", data: { passes: 1, fails: 0 } }], { environment, now });
    await recordProjectNotes(main, [{ kind: "check", key: "test", source: "run-2", text: "'test' takes about 5 s" }], { environment, now });
    const notes = await readProjectNotes(main, { environment, now });
    assert.deepEqual(notes.map((note) => [note.id, note.count, note.source]), [["check:test", 2, "run-2"]], "the 47-day-old drift note faded; the check note was confirmed twice");
    assert.ok(existsSync(projectNotesPath(a.id, environment)));
    assert.ok(!existsSync(join(main, ".notched")), "nothing is written into the project");
    assert.match(readFileSync(projectNotesPath(a.id, environment), "utf8"), /"schema": "notched.project-notes\/1"/);
    assert.equal(describeProjectNotes(notes), "- checks: 'test' takes about 5 s (seen in 2 runs)");
    assert.equal(describeProjectNotes(notes, { kinds: ["drift"] }), undefined);
    const long = await recordProjectNotes(main, [{ kind: "correction", key: "x", source: "you", text: "y".repeat(500) }, { kind: "check", key: "bad key!", source: "r", text: "dropped" }], { environment, now });
    assert.equal(long.find((note) => note.kind === "correction")!.text.length, 200);
    assert.equal(long.some((note) => note.text === "dropped"), false, "keys must be plain");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
