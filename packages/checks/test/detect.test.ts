import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { detectProjectChecks, resolveProjectChecks } from "../src/detect.js";

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "notched-detect-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

test("package.json typecheck and test scripts become checks, run with the project's package manager", (t) => {
  const root = project({ "package.json": JSON.stringify({ scripts: { test: "vitest run", typecheck: "tsc --noEmit", lint: "eslint ." } }), "pnpm-lock.yaml": "" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const found = detectProjectChecks(root)!;
  assert.equal(found.source, "detected");
  assert.deepEqual(found.config.checks.map((check) => `${check.id}=${check.command.join(" ")}`), ["typecheck=pnpm run typecheck", "test=pnpm run test"]);
  assert.match(found.descriptions[1]!, /found in the "test" script in package\.json/);
});

test("npm's placeholder test script is not a check, and a project with nothing has no checks", (t) => {
  const root = project({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(detectProjectChecks(root), undefined);
});

test("Rust, Go, and pytest projects get their usual test command", (t) => {
  const root = project({ "Cargo.toml": "[package]", "go.mod": "module x", "pyproject.toml": "[tool.pytest.ini_options]\n" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(detectProjectChecks(root)!.config.checks.map((check) => check.id), ["cargo-test", "go-test", "pytest"]);
});

test("a project's notched.config.json wins, and an invalid one is an error rather than replaced by detection", async (t) => {
  const root = project({
    "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    "notched.config.json": JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "--version"], timeoutMs: 1000 }] }),
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const found = (await resolveProjectChecks(root))!;
  assert.equal(found.source, "file");
  assert.deepEqual(found.config.checks.map((check) => check.id), ["unit"]);
  writeFileSync(join(root, "notched.config.json"), "{}");
  await assert.rejects(resolveProjectChecks(root), /Invalid notched\.config\.json/);
});

test("Godot test scripts are named, never run, and only in a Godot project", async () => {
  const { describeNotFound, findLooseTests, folderHasCode, onlyDocuments, resolveProjectChecks } = await import("../src/index.js");
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "notched-godot-"));
  try {
    mkdirSync(join(dir, "tests"));
    for (const name of ["run_tests.gd", "fight_test.gd", "test_jump.gd", "player.gd", "run_tests.gd.uid"]) writeFileSync(join(dir, "tests", name), "extends SceneTree\n");
    assert.deepEqual(findLooseTests(dir), [], "without project.godot these are not known to be tests");
    writeFileSync(join(dir, "project.godot"), "config_version=5\n");
    assert.deepEqual(findLooseTests(dir), ["tests/fight_test.gd", "tests/run_tests.gd", "tests/test_jump.gd"]);
    assert.match(describeNotFound(dir, "test"), /tests\/test_jump\.gd\. Ask the user once.*"command": \["godot", "--headless", "--path", "\.", "--script", "tests\/fight_test\.gd"\]/);
    assert.equal(await resolveProjectChecks(dir), undefined, "a loose test is never run by itself");
    rmSync(join(dir, "tests"), { recursive: true });
    assert.equal(folderHasCode(dir), true, "a Godot project is code");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(onlyDocuments(["README.md", "docs/a.rst"]), true);
  assert.equal(onlyDocuments(["README.md", "a.ts"]), false);
  assert.equal(onlyDocuments(["requirements.txt"]), false);
  assert.equal(onlyDocuments([]), false);
});
