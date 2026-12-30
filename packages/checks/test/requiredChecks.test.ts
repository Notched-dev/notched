import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRole, matchRequiredChecks } from "../src/index.js";

test("what a check does, from its id and command", () => {
  assert.equal(checkRole("test-suite", ["pnpm", "test"]), "test");
  assert.equal(checkRole("unit", ["python", "-m", "pytest"]), "test");
  assert.equal(checkRole("go", ["go", "test", "./..."]), "test");
  assert.equal(checkRole("types", ["pnpm", "exec", "tsc", "--noEmit"]), "typecheck");
  assert.equal(checkRole("typecheck", ["pnpm", "typecheck"]), "typecheck");
  assert.equal(checkRole("style", ["npx", "eslint", "."]), "lint");
  assert.equal(checkRole("x", ["make"]), undefined);
});

test("1: a required 'test' is the project's only test-running check, whatever its name", () => {
  const match = matchRequiredChecks(["test"], [{ id: "typecheck", argv: ["pnpm", "typecheck"] }, { id: "test-suite", argv: ["pnpm", "test"] }]);
  assert.equal(match.matched.get("test"), "test-suite");
  assert.deepEqual(match.byRole, [{ required: "test", checkId: "test-suite", role: "test" }]);
  assert.deepEqual(match.missing, []);
  assert.equal(matchRequiredChecks(["test"], [{ id: "test", argv: ["npm", "test"] }, { id: "e2e", argv: ["npm", "run", "test:e2e"] }]).matched.get("test"), "test", "an exact id always wins");
});

test("2: nothing runs tests: the message names the project's checks and what to add", () => {
  const match = matchRequiredChecks(["test"], [{ id: "typecheck", argv: ["pnpm", "typecheck"] }]);
  assert.equal(match.matched.size, 0);
  assert.match(match.missing[0]!.advice, /no check here runs tests \(the project's checks: 'typecheck'\); add one with the id 'test'/);
});

test("3: two checks could be the test check: no guess, it names both", () => {
  const match = matchRequiredChecks(["test"], [{ id: "unit", argv: ["pnpm", "test:unit"] }, { id: "e2e", argv: ["pnpm", "test:e2e"] }]);
  assert.equal(match.matched.size, 0);
  assert.match(match.missing[0]!.advice, /'test' could be any of 'unit', 'e2e'; name the one this Profile should use 'test'/);
});

test("folderHasCode: notes and docs are not code; a project file or a source file is, also a few folders down", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { folderHasCode } = await import("../src/index.js");
  const dir = mkdtempSync(join(tmpdir(), "notched-code-"));
  try {
    mkdirSync(join(dir, "notes", "2026"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "notes");
    writeFileSync(join(dir, "notes", "2026", "plan.txt"), "x");
    writeFileSync(join(dir, "notched.config.json"), "{}");
    mkdirSync(join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "x", "index.js"), "");
    assert.equal(folderHasCode(dir), false, "docs, notes, Notched config and installed dependencies are not code");
    writeFileSync(join(dir, "notes", "2026", "tool.py"), "print(1)");
    assert.equal(folderHasCode(dir), true, "a source file two folders down");
    rmSync(join(dir, "notes", "2026", "tool.py"));
    writeFileSync(join(dir, "Cargo.toml"), "");
    assert.equal(folderHasCode(dir), true, "a project file");
    assert.equal(folderHasCode(dir, 1), true, "too large to look through counts as code");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
