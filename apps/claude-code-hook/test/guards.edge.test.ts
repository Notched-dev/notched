import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { workingTreeFingerprint } from "@notched/adapter-claude-code";
import type { GuardCheck } from "@notched/profiles";
import { label, runGuard } from "../src/guards.js";

/** A scratch git repository with the given files, and a fingerprint helper that keeps its index outside the repo. */
interface Repo {
  dir: string;
  put(file: string, content: string): void;
  remove(file: string): void;
  move(from: string, to: string): void;
  fingerprint(): Promise<string>;
}

async function withRepo(files: Record<string, string>, fn: (repo: Repo) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "notched-edge-guards-"));
  const scratch = mkdtempSync(join(tmpdir(), "notched-edge-guards-index-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true, stdio: "ignore" });
    const put = (file: string, content: string) => {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), content);
    };
    for (const [file, content] of Object.entries(files)) put(file, content);
    await fn({
      dir,
      put,
      remove: (file) => unlinkSync(join(dir, file)),
      move: (from, to) => {
        mkdirSync(dirname(join(dir, to)), { recursive: true });
        renameSync(join(dir, from), join(dir, to));
      },
      fingerprint: async () => {
        const value = await workingTreeFingerprint(dir, scratch);
        assert.ok(value, "git must fingerprint the scratch repository");
        return value;
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

const ALL: GuardCheck[] = [
  { kind: "dependencies-unchanged" },
  { kind: "tests-not-removed" },
  { kind: "files-unchanged", glob: "**" },
  { kind: "no-new-files", glob: "**" },
];

const PKG = (deps: Record<string, string>, extra: Record<string, unknown> = {}) => JSON.stringify({ name: "p", ...extra, dependencies: deps }, null, 2);

// ------------------------------------------------------------------ UNKNOWN, never a guessed PASS

test("guards: without both fingerprints every guard is UNKNOWN, never PASS", async () => {
  await withRepo({ "a.ts": "1\n" }, async (repo) => {
    const fp = await repo.fingerprint();
    for (const check of ALL) {
      for (const [start, stop] of [[undefined, fp], [fp, undefined], [undefined, undefined], ["git-tree:nothex", fp], [fp, "sha:abc"]] as const) {
        const result = await runGuard(check, repo.dir, start, stop);
        assert.equal(result.status, "UNKNOWN", `${label(check)} with ${String(start)} / ${String(stop)}`);
        assert.match(result.summary, new RegExp(label(check).replace(/[()*]/g, "\\$&")));
      }
    }
  });
});

test("guards: two well-formed fingerprints git does not know are UNKNOWN", async () => {
  await withRepo({ "a.ts": "1\n" }, async (repo) => {
    const a = `git-tree:${"1".repeat(40)}`;
    const b = `git-tree:${"2".repeat(40)}`;
    for (const check of ALL) assert.equal((await runGuard(check, repo.dir, a, b)).status, "UNKNOWN", label(check));
  });
});

test("when both fingerprints name the same tree git cannot read, tests-not-removed and no-new-files return UNKNOWN instead of throwing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-edge-guards-norepo-"));
  try {
    const same = `git-tree:${"3".repeat(40)}`;
    // Identical fingerprints mean nothing changed, so files-unchanged may pass; these two must read the tree itself.
    for (const check of ALL.filter((item) => item.kind === "tests-not-removed" || item.kind === "no-new-files")) {
      const result = await runGuard(check, dir, same, same);
      assert.equal(result.status, "UNKNOWN", `${label(check)} must answer UNKNOWN when git cannot read the tree`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ empty diff

test("guards: an unchanged project passes every guard, with plain summaries", async () => {
  await withRepo({ "package.json": PKG({ left: "1.0.0" }), "test/a.test.js": "t\n", "src/a.ts": "1\n" }, async (repo) => {
    const fp = await repo.fingerprint();
    for (const check of ALL) assert.equal((await runGuard(check, repo.dir, fp, fp)).status, "PASS", label(check));
    assert.equal((await runGuard({ kind: "dependencies-unchanged" }, repo.dir, fp, fp)).summary, "No dependency file changed.");
    assert.match((await runGuard({ kind: "tests-not-removed" }, repo.dir, fp, fp)).summary, /1 before, 1 now/);
  });
});

// ------------------------------------------------------------------ files-unchanged(glob)

test("files-unchanged: nested edits and deletions under a ** glob fail; changes elsewhere pass", async () => {
  await withRepo({ "src/core/a.ts": "1\n", "src/b.ts": "1\n", "docs/readme.md": "x\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("docs/readme.md", "y\n");
    const docsOnly = await repo.fingerprint();
    const check: GuardCheck = { kind: "files-unchanged", glob: "src/**/*.ts" };
    assert.equal((await runGuard(check, repo.dir, start, docsOnly)).status, "PASS");

    repo.put("src/core/a.ts", "2\n");
    const nested = await repo.fingerprint();
    const edited = await runGuard(check, repo.dir, start, nested);
    assert.equal(edited.status, "FAIL");
    assert.match(edited.summary, /src\/core\/a\.ts/);
    assert.doesNotMatch(edited.summary, /readme/);

    repo.remove("src/b.ts");
    const deleted = await runGuard(check, repo.dir, nested, await repo.fingerprint());
    assert.equal(deleted.status, "FAIL", "deleting a protected file is a change");
    assert.match(deleted.summary, /src\/b\.ts/);
  });
});

test("files-unchanged: a name-only glob protects that file in every folder", async () => {
  await withRepo({ "pnpm-lock.yaml": "a\n", "packages/x/pnpm-lock.yaml": "a\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("packages/x/pnpm-lock.yaml", "b\n");
    const result = await runGuard({ kind: "files-unchanged", glob: "pnpm-lock.yaml" }, repo.dir, start, await repo.fingerprint());
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /packages\/x\/pnpm-lock\.yaml/);
  });
});

test("files-unchanged: an untracked file the run edits still counts (the fingerprint includes untracked files)", async () => {
  await withRepo({ "config/secret.json": "{}" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("config/secret.json", "{\"a\":1}");
    assert.equal((await runGuard({ kind: "files-unchanged", glob: "config/*.json" }, repo.dir, start, await repo.fingerprint())).status, "FAIL");
  });
});

// ------------------------------------------------------------------ no-new-files(glob)

test("no-new-files: a new nested file fails; editing or deleting an existing match passes", async () => {
  await withRepo({ "db/migrations/001.sql": "a\n", "db/migrations/002.sql": "a\n" }, async (repo) => {
    const check: GuardCheck = { kind: "no-new-files", glob: "**/*.sql" };
    const start = await repo.fingerprint();
    repo.put("db/migrations/001.sql", "b\n");
    repo.remove("db/migrations/002.sql");
    const editedAndDeleted = await repo.fingerprint();
    assert.equal((await runGuard(check, repo.dir, start, editedAndDeleted)).status, "PASS");

    repo.put("db/migrations/deep/003.sql", "c\n");
    repo.put("db/notes.md", "not sql\n");
    const added = await runGuard(check, repo.dir, start, await repo.fingerprint());
    assert.equal(added.status, "FAIL");
    assert.match(added.summary, /db\/migrations\/deep\/003\.sql/);
    assert.doesNotMatch(added.summary, /notes\.md/);
  });
});

test("no-new-files: a renamed match is a new file at its new path", async () => {
  await withRepo({ "db/001.sql": "a\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.move("db/001.sql", "db/001_renamed.sql");
    const result = await runGuard({ kind: "no-new-files", glob: "db/*.sql" }, repo.dir, start, await repo.fingerprint());
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /db\/001_renamed\.sql/);
    assert.doesNotMatch(result.summary, /db\/001\.sql/);
  });
});

test("no-new-files: a file added and removed again within the run is not new", async () => {
  await withRepo({ "a.ts": "1\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("tmp/scratch.ts", "x\n");
    repo.remove("tmp/scratch.ts");
    repo.put("a.ts", "2\n");
    assert.equal((await runGuard({ kind: "no-new-files", glob: "**/*.ts" }, repo.dir, start, await repo.fingerprint())).status, "PASS");
  });
});

// ------------------------------------------------------------------ tests-not-removed

test("tests-not-removed: each recognized test file shape counts; deleting one fails", async () => {
  const shapes = ["test/unit/a.js", "tests/b.py", "src/__tests__/c.tsx", "spec/d.rb", "src/e.test.ts", "src/f.spec.mjs", "src/g-test.cjs", "pkg/h_test.go", "py/test_i.py", "py/j_test.py"];
  for (const shape of shapes) {
    await withRepo({ [shape]: "t\n", "src/keep.ts": "1\n" }, async (repo) => {
      const start = await repo.fingerprint();
      repo.remove(shape);
      const result = await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint());
      assert.equal(result.status, "FAIL", shape);
      assert.match(result.summary, new RegExp(shape.replace(/[.]/g, "\\.")), shape);
    });
  }
});

test("tests-not-removed: deleting files that only look like tests passes", async () => {
  await withRepo({ "src/latest.js": "1\n", "src/contest.ts": "1\n", "src/testing.ts": "1\n", "attest_util.py": "1\n", "test/a.test.js": "t\n" }, async (repo) => {
    const start = await repo.fingerprint();
    for (const file of ["src/latest.js", "src/contest.ts", "src/testing.ts", "attest_util.py"]) repo.remove(file);
    const result = await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint());
    assert.equal(result.status, "PASS", result.summary);
  });
});

test("tests-not-removed: adding tests passes, and an added test does not hide a deleted one", async () => {
  // Distinct contents, as real test files have: the same contents under a new name is a move, not a new test.
  await withRepo({ "test/a.test.js": "a\n", "test/b.test.js": "b\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("test/c.test.js", "c\n");
    assert.equal((await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint())).status, "PASS");
    repo.remove("test/a.test.js");
    repo.put("test/d.test.js", "d\n");
    const swapped = await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint());
    assert.equal(swapped.status, "FAIL", "the count went up, but a.test.js is gone");
    assert.match(swapped.summary, /test\/a\.test\.js/);
  });
});

test("tests-not-removed: an untracked test file present at the start and deleted is caught", async () => {
  await withRepo({ "src/new.test.ts": "t\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.remove("src/new.test.ts");
    assert.equal((await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint())).status, "FAIL");
  });
});

test("renaming a test file (same contents, same count) is not reported as a removed test", async () => {
  await withRepo({ "test/old-name.test.js": "test('a', () => {});\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.move("test/old-name.test.js", "test/new-name.test.js");
    const result = await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint());
    assert.equal(result.status, "PASS", result.summary);
  });
});

test("renaming a test file to a name the test runner skips switches it off, and is reported as removed", async () => {
  await withRepo({ "tests/test_payment.py": "def test_pay(): pass\n", "src/a.test.ts": "test('a', () => {});\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.move("tests/test_payment.py", "tests/payment_disabled.py");
    const python = await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint());
    assert.equal(python.status, "FAIL", python.summary);
    assert.match(python.summary, /tests\/test_payment\.py/);
  });
  await withRepo({ "src/a.test.ts": "test('a', () => {});\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.move("src/a.test.ts", "tests/old/a.ts.bak");
    assert.equal((await runGuard({ kind: "tests-not-removed" }, repo.dir, start, await repo.fingerprint())).status, "FAIL");
  });
});

// ------------------------------------------------------------------ dependencies-unchanged

test("dependencies-unchanged: a version bump is a change, named both ways", async () => {
  await withRepo({ "package.json": PKG({ left: "1.0.0" }) }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("package.json", PKG({ left: "2.0.0" }));
    const result = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(result.status, "FAIL");
    assert.match(result.summary, /added left@2\.0\.0/);
    assert.match(result.summary, /removed left@1\.0\.0/);
  });
});

test("dependencies-unchanged: other package.json edits, key order, and formatting pass", async () => {
  await withRepo({ "package.json": PKG({ a: "1", b: "2" }, { scripts: { test: "x" } }) }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("package.json", JSON.stringify({ dependencies: { b: "2", a: "1" }, name: "p", scripts: { test: "y" }, version: "9.9.9" }));
    const result = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(result.status, "PASS", result.summary);
    assert.match(result.summary, /package\.json changed in other ways/);
  });
});

test("dependencies-unchanged: devDependencies, peer, optional, and nested workspace package.json files count", async () => {
  for (const key of ["devDependencies", "peerDependencies", "optionalDependencies"]) {
    await withRepo({ "packages/x/package.json": JSON.stringify({ name: "x" }) }, async (repo) => {
      const start = await repo.fingerprint();
      repo.put("packages/x/package.json", JSON.stringify({ name: "x", [key]: { added: "^1.0.0" } }));
      const result = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
      assert.equal(result.status, "FAIL", key);
      assert.match(result.summary, /packages\/x\/package\.json: added added@\^1\.0\.0/);
    });
  }
});

test("dependencies-unchanged: a deleted, a newly added, or an unreadable package.json is a change", async () => {
  await withRepo({ "package.json": PKG({ left: "1.0.0" }) }, async (repo) => {
    const start = await repo.fingerprint();
    repo.remove("package.json");
    const deleted = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(deleted.status, "FAIL");
    assert.match(deleted.summary, /removed left@1\.0\.0/);

    repo.put("package.json", "{ broken json");
    const broken = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(broken.status, "FAIL", "an unreadable dependency list is never a pass");
    assert.match(broken.summary, /could not be read as a dependency list/);

    repo.put("tools/package.json", PKG({ newdep: "1" }));
    repo.put("package.json", PKG({ left: "1.0.0" }));
    const added = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(added.status, "FAIL");
    assert.match(added.summary, /tools\/package\.json: added newdep@1/);
  });
});

test("dependencies-unchanged: a package.json without dependencies that becomes empty JSON still passes", async () => {
  await withRepo({ "package.json": JSON.stringify({ name: "p" }) }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("package.json", "{}");
    assert.equal((await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint())).status, "PASS");
  });
});

test("dependencies-unchanged: line-based files ignore comments, blank lines, and line endings, but not new requirements", async () => {
  await withRepo({ "requirements.txt": "requests==2.0\nflask==3.0\n", "svc/go.mod": "module x\n\nrequire a v1.0.0\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("requirements.txt", "# pinned\r\nrequests==2.0\r\n\r\n   flask==3.0   \r\n");
    repo.put("svc/go.mod", "module x\n// comment\nrequire a v1.0.0\n");
    const cosmetic = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(cosmetic.status, "PASS", cosmetic.summary);

    repo.put("requirements.txt", "requests==2.0\nflask==3.0\nnumpy==2.0\n");
    const added = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(added.status, "FAIL");
    assert.match(added.summary, /requirements\.txt: added numpy==2\.0/);
  });
});

test("dependencies-unchanged: a file that is only named like a dependency file elsewhere is ignored", async () => {
  await withRepo({ "docs/package.json.md": "x\n", "my-requirements.txt": "a\n" }, async (repo) => {
    const start = await repo.fingerprint();
    repo.put("docs/package.json.md", "y\n");
    repo.put("my-requirements.txt", "b\n");
    const result = await runGuard({ kind: "dependencies-unchanged" }, repo.dir, start, await repo.fingerprint());
    assert.equal(result.status, "PASS");
    assert.equal(result.summary, "No dependency file changed.");
  });
});
