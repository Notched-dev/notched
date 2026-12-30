import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { describeNotFound, detectProjectChecks, findLooseTests, matchRequiredChecks, runProjectChecks, setupProblem } from "@notched/checks";
import { initRepo } from "../../../scripts/test-repo.js";

// Tests that are not in the top folder. The layouts are made up here to look like real ones.
function project(files: Record<string, string>, fn: (root: string) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "notched-nested-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return Promise.resolve(fn(root)).finally(() => rmSync(root, { recursive: true, force: true }));
}

const PASSING = JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } });
const FAILING = JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } });

test("pytest settings two folders down are found and run there", () =>
  project({ "repo/backend/pytest.ini": "[pytest]\n", "repo/backend/app.py": "x = 1\n", "notes.md": "n\n" }, (root) => {
    const found = detectProjectChecks(root)!;
    assert.equal(found.nested, true);
    assert.deepEqual(found.config.checks.map((check) => [check.id, check.command.join(" ")]), [["pytest", "python -m pytest"]]);
    assert.equal(found.config.checks[0]!.workingDirectory.replaceAll("\\", "/").endsWith("repo/backend"), true);
    assert.equal(matchRequiredChecks(["test"], [{ id: "pytest", argv: ["python", "-m", "pytest"] }], { together: true }).matched.get("test"), "pytest");
  }));

test("loose test scripts are named, never run", () =>
  project({ "business/test.py": "print(1)\n", "business/test_app.py": "print(1)\n", "business/app.py": "x = 1\n" }, (root) => {
    assert.equal(detectProjectChecks(root), undefined);
    assert.deepEqual([...findLooseTests(root)].sort(), ["business/test.py", "business/test_app.py"]);
    const said = describeNotFound(root, "test");
    assert.match(said, /does not know whether it may run them: business\/test/);
    assert.match(said, /business\/test_app\.py/);
    assert.match(said, /business\/test\.py/);
    assert.match(said, /Ask the user once/);
    assert.match(said, /with your Write tool/, "and how, since a shell command is blocked");
  }));

test("a setup in the top folder is used alone, as before", () =>
  project({ "package.json": PASSING, "sub/package.json": FAILING, "sub/pytest.ini": "[pytest]\n" }, (root) => {
    const found = detectProjectChecks(root)!;
    assert.equal(found.nested, undefined);
    assert.deepEqual(found.config.checks.map((check) => check.id), ["test"]);
  }));

test("nothing inside node_modules, .venv or the other skipped folders is found", () =>
  project({ "node_modules/a/package.json": PASSING, ".venv/pytest.ini": "[pytest]\n", "dist/test.py": "x\n", "build/go.mod": "module a\n", "a/b/c/d/package.json": PASSING }, (root) => {
    assert.equal(detectProjectChecks(root), undefined);
    assert.deepEqual(findLooseTests(root), []);
    assert.match(describeNotFound(root, "test"), /no tests in this folder or three folders down/);
  }));

test("several test setups below the top stand for the test together: all must pass", () =>
  project({ "web/package.json": PASSING, "api/package.json": FAILING }, async (root) => {
    const found = detectProjectChecks(root)!;
    assert.deepEqual(found.config.checks.map((check) => check.id), ["test-api", "test-web"]);
    const runs = await runProjectChecks(root, found.config.checks, { runId: "nested-run" });
    assert.deepEqual(runs.map((run) => run.status).sort(), ["FAIL", "PASS"]);
    const match = matchRequiredChecks(["test"], runs.map((run) => ({ id: run.checkId, argv: run.argv })), { together: true });
    assert.deepEqual(match.together.get("test"), ["test-api", "test-web"]);
    // For names a person chose in a config file, Notched still does not guess between two.
    assert.equal(matchRequiredChecks(["test"], runs.map((run) => ({ id: run.checkId, argv: run.argv }))).missing.length, 1);
  }));

test("a found check that cannot start is about setup, not a failing test", () =>
  project({ "app/pytest.ini": "[pytest]\n", "app/mine.py": "x = 1\n" }, (root) => {
    const dir = join(root, "app");
    assert.match(setupProblem(["python", "-m", "pytest"], dir, root, 1, "python: No module named pytest")!, /pytest is not installed/);
    assert.match(setupProblem(["python", "-m", "pytest"], dir, root, 2, "ModuleNotFoundError: No module named 'flask'")!, /'flask' is not installed/);
    assert.equal(setupProblem(["python", "-m", "pytest"], dir, root, 2, "ModuleNotFoundError: No module named 'mine'"), undefined, "the project's own module missing is a real failure");
    assert.equal(setupProblem(["python", "-m", "pytest"], dir, root, 1, "assert 1 == 2"), undefined);
    assert.match(setupProblem(["npm", "run", "test"], dir, root, 1, "'vitest' is not recognized as an internal or external command")!, /no node_modules/);
  }));

test("a nested test script swapped for one that always passes is seen", async () => {
  const { changedChecks } = await import("../src/guards.js");
  const { workingTreeFingerprint } = await import("@notched/adapter-claude-code");
  const { execFileSync } = await import("node:child_process");
  await project({ "web/package.json": FAILING }, async (root) => {
    initRepo(root);
    const state = join(root, ".notched", "claude-code");
    const before = await workingTreeFingerprint(root, state);
    writeFileSync(join(root, "web", "package.json"), PASSING);
    const swapped = await changedChecks(root, before, await workingTreeFingerprint(root, state));
    assert.deepEqual(swapped.map((item) => item.name), ["test (in web)"]);
  });
});
