import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { listLibrary, type LibraryEntry } from "@notched/profiles";
import { pickEdition } from "../src/index.js";

const repoRoot = resolve(process.cwd());
const builtInDir = resolve(repoRoot, "packages/profiles/library");

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "notched-picker-"));
  for (const [path, contents] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents);
  }
  execFileSync("git", ["init", "--quiet"], { cwd: root });
  return root;
}

async function entries(root: string): Promise<LibraryEntry[]> {
  return (await listLibrary({ builtInDir, libraryDir: join(root, "missing-library") })).entries;
}

test("small project without checks or tests gets the cautious Light placeholder recommendation", async (t) => {
  const root = fixture({ "src/index.ts": "export const value = 1;", ".gitignore": "ignored/\n", "ignored/payments/stripe.ts": "ignored" , ".env.local": "must-not-be-read" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await pickEdition({ projectRoot: root, entries: await entries(root) });
  assert.equal(result.recommendations[0]?.intensityId, "light");
  assert.deepEqual(result.signals.languages, [{ id: "typescript", fileCount: 1 }]);
  assert.equal(result.signals.testFileCount, 0);
  assert.equal(result.signals.checks.configured, false);
  assert.equal(result.signals.repository.fileCount, 2); // source and .gitignore; ignored files are excluded
  assert.deepEqual(result.signals.riskyAreas, []);
  assert.equal(result.signals.ruleStatus, "UNRESEARCHED_PLACEHOLDERS");
  assert.match(result.signals.ruleNotice, /unresearched placeholders/);
  assert.equal(JSON.stringify(result).includes("must-not-be-read"), false);
});

test("without notched.supervisor.json, a risky project is not steered to Strict, which could not be set up", async (t) => {
  const checks = JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "typecheck", command: ["node", "--version"], timeoutMs: 30_000 }] });
  const root = fixture({
    "src/auth/login.ts": "export {};",
    "src/auth/login.test.ts": "test();",
    "notched.config.json": checks,
    "notched.council.json": "{}",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await pickEdition({ projectRoot: root, entries: await entries(root) });
  assert.equal(result.signals.supervisorConfigured, false);
  assert.notEqual(result.recommendations[0]?.intensityId, "strict");
  const strict = result.recommendations.find((item) => item.intensityId === "strict")!;
  assert.ok(strict.reasons.some((reason) => /notched\.supervisor\.json/.test(reason)));
});

test("web project with auth, tests, configured checks, Council, and Supervisor recommends Strict", async (t) => {
  const checks = JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "typecheck", command: ["node", "--version"], timeoutMs: 30_000 }] });
  const root = fixture({
    "src/auth/login.ts": "export {};",
    "src/auth/login.test.ts": "test();",
    "src/index.tsx": "export {};",
    "notched.config.json": checks,
    "notched.council.json": "{}",
    "notched.supervisor.json": "{}",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await pickEdition({ projectRoot: root, entries: await entries(root) });
  assert.equal(result.recommendations[0]?.intensityId, "strict");
  assert.equal(result.signals.checks.configured, true);
  assert.equal(result.signals.checks.count, 1);
  assert.equal(result.signals.councilConfigured, true);
  assert.ok(result.signals.riskyAreas.includes("authentication"));
  assert.ok(result.signals.sectors.includes("web"));
});

test("checked monorepo recommends Standard and future sector entries rank when their sector matches", async (t) => {
  const checks = JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "tests", command: ["node", "--version"], timeoutMs: 30_000 }] });
  const root = fixture({
    "packages/core/src/index.ts": "export {};",
    "packages/core/test/core.test.ts": "test();",
    "packages/web/src/app.tsx": "export {};",
    "analysis/transform.py": "pass",
    "notched.config.json": checks,
    "notched.council.json": "{}",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const library = await entries(root);
  const core = library[0]!;
  const webEntry: LibraryEntry = { ...core, sector: "web", intensities: core.intensities.map((item) => ({ ...item, editionId: `test/${core.profileId}-web-${item.id}` })) };
  const result = await pickEdition({ projectRoot: root, entries: [...library, webEntry] });
  assert.equal(result.recommendations[0]?.intensityId, "standard");
  assert.ok(result.signals.languages.some((item) => item.id === "typescript"));
  assert.ok(result.signals.languages.some((item) => item.id === "python"));
  assert.ok(result.signals.sectors.includes("web"));
  assert.ok(result.signals.sectors.includes("data"));
  assert.ok(result.recommendations.some((item) => item.editionId.startsWith("test/") && item.reasons.some((reason) => reason.includes("sector matches"))));
});

test("settings set up once for the machine count: Council and Supervisor in ~/.notched are not 'absent'", async (t) => {
  const checks = JSON.stringify({ schemaVersion: "notched.checks/1", checks: [{ id: "typecheck", command: ["node", "--version"], timeoutMs: 30_000 }] });
  const root = fixture({ "src/auth/login.ts": "export {};", "src/auth/login.test.ts": "test();", "notched.config.json": checks });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "machine-home");
  mkdirSync(home);
  writeFileSync(join(home, "notched.council.json"), "{}");
  writeFileSync(join(home, "notched.supervisor.json"), "{}");
  const withoutMachine = await pickEdition({ projectRoot: root, entries: await entries(root), environment: { NOTCHED_HOME: join(root, "no-home") } });
  assert.equal(withoutMachine.signals.councilConfigured, false);
  const withMachine = await pickEdition({ projectRoot: root, entries: await entries(root), environment: { NOTCHED_HOME: home } });
  assert.equal(withMachine.signals.councilConfigured, true);
  assert.equal(withMachine.signals.supervisorConfigured, true);
  assert.equal(withMachine.recommendations[0]?.intensityId, "strict");
});

test("checks the Stop gate finds in the project's files count as checks: no setup needed for Standard", async (t) => {
  const root = fixture({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }), "src/todos.js": "export {};", "test/todos.test.js": "test();", "notched.council.json": "{}" });
  const placeholder = fixture({ "package.json": JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } }), "src/a.js": "export {};" });
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(placeholder, { recursive: true, force: true }); });
  const result = await pickEdition({ projectRoot: root, entries: await entries(root) });
  assert.deepEqual(result.signals.checks, { configExists: false, configured: true, valid: true, count: 1, source: "detected" });
  assert.equal(result.signals.councilConfigured, true);
  assert.equal(result.recommendations[0]?.intensityId, "standard");
  assert.match(result.recommendations[0]!.reasons.join(" "), /checks found in the project's files/);
  assert.ok(!result.recommendations.some((item) => item.reasons.some((reason) => /no valid project checks/.test(reason))));
  const none = await pickEdition({ projectRoot: placeholder, entries: await entries(placeholder) });
  assert.deepEqual(none.signals.checks, { configExists: false, configured: false, valid: true, count: 0, source: "none" }, "npm's placeholder test is not a check");
});

test("an invalid notched.config.json is not replaced by detected checks", async (t) => {
  const root = fixture({ "notched.config.json": "{ not json", "package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = await pickEdition({ projectRoot: root, entries: await entries(root) });
  assert.deepEqual(result.signals.checks, { configExists: true, configured: false, valid: false, count: 0, source: "none" });
});
