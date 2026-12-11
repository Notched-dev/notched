import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runProjectChecks } from "../src/runner.js";
import { validateProjectChecksConfig } from "../src/config.js";
import type { ProjectCheck } from "../src/config.js";

const check = (id: string, command: string[], extra: Partial<ProjectCheck> = {}): ProjectCheck => ({
  // Generous default: starting Node on a loaded Windows machine (for example inside a Notched Stop hook) can take
  // more than a second. Only the dedicated timeout case uses a short limit.
  id, command, workingDirectory: process.cwd(), timeoutMs: 30000, supportsRequirements: [], ...extra,
});

test("check config rejects unknown fields, duplicate IDs and escaping directories", () => {
  const base = { schemaVersion: "notched.checks/1", checks: [{ id: "unit", command: ["node", "--version"], workingDirectory: ".", timeoutMs: 10 }] };
  assert.equal(validateProjectChecksConfig(base, process.cwd()).config?.checks.length, 1);
  assert.equal(validateProjectChecksConfig({ ...base, unexpected: true }, process.cwd()).config, undefined);
  assert.equal(validateProjectChecksConfig({ ...base, checks: [...base.checks, base.checks[0]] }, process.cwd()).config, undefined);
  assert.equal(validateProjectChecksConfig({ ...base, checks: [{ ...base.checks[0], workingDirectory: ".." }] }, process.cwd()).config, undefined);
});

test("runner maps pass, nonzero, timeout and spawn failure to PASS, FAIL and UNKNOWN", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-check-"));
  try {
    const [pass, fail, timeout, missing] = await runProjectChecks(root, [
      check("pass", [process.execPath, "-e", "process.stdout.write('ok')"]),
      check("fail", [process.execPath, "-e", "process.exit(7)"]),
      check("timeout", [process.execPath, "-e", "setTimeout(()=>{},5000)"], { timeoutMs: 40 }),
      check("missing", ["not-a-real-notched-check-command"]),
    ]);
    assert.equal(pass?.status, "PASS", pass?.unknownReason);
    assert.equal(fail?.status, "FAIL");
    assert.equal(timeout?.status, "UNKNOWN");
    assert.equal(timeout?.unknownReason, "timeout");
    assert.equal(missing?.status, "UNKNOWN");
    assert.match(missing?.unknownReason ?? "", /spawn-failure/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("runner bounds evidence output and records its digest reference", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-check-output-"));
  try {
    const [result] = await runProjectChecks(root, [check("large", [process.execPath, "-e", "process.stdout.write('x'.repeat(1000))"])], { runId: "r1", outputLimitBytes: 32 });
    assert.equal(result?.outputTruncated, true, result?.unknownReason);
    assert.match(result?.evidenceSha256 ?? "", /^sha256:[a-f0-9]{64}$/);
    const log = await readFile(join(root, ".notched/evidence/r1/large.log"));
    assert.equal(log.length, 32);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Windows pnpm shim is invoked through its underlying Node entry point", async () => {
  if (process.platform !== "win32") return;
  const root = process.cwd();
  const results = await runProjectChecks(root, [
    check("pnpm-shim", ["pnpm", "--version"], { workingDirectory: root, timeoutMs: 15000 }),
    check("npm-shim", ["npm", "--version"], { workingDirectory: root, timeoutMs: 15000 }),
  ], { runId: `shim-${Date.now()}` });
  assert.deepEqual(results.map((result) => result.status), ["PASS", "PASS"], results.map((result) => result.unknownReason).join("; "));
});

test("Windows timeout cleanup is bounded when the command creates a child process", async () => {
  if (process.platform !== "win32") return;
  const root = await mkdtemp(join(tmpdir(), "notched-check-tree-timeout-"));
  try {
    const childCode = "require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'inherit',windowsHide:true});setTimeout(()=>{},60000)";
    const before = Date.now();
    const [result] = await runProjectChecks(root, [check("tree-timeout", [process.execPath, "-e", childCode], { timeoutMs: 100 })]);
    assert.equal(result?.status, "UNKNOWN");
    assert.equal(result?.unknownReason, "timeout");
    assert.ok(Date.now() - before < 5_000, `timeout cleanup took ${Date.now() - before}ms`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a total time budget stops a long check and reports the checks it could not start as UNKNOWN, never PASS", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-check-"));
  try {
    const [slow, skipped] = await runProjectChecks(root, [
      check("slow", [process.execPath, "-e", "setTimeout(()=>{},10000)"]),
      check("after", [process.execPath, "-e", "process.stdout.write('ok')"]),
    ], { totalTimeoutMs: 1500 });
    assert.equal(slow!.status, "UNKNOWN");
    assert.match(slow!.unknownReason!, /time Notched has for checks at this stop ran out/);
    assert.equal(skipped!.status, "UNKNOWN");
    assert.match(skipped!.unknownReason!, /^not-run:/);
    assert.match(await readFile(join(root, skipped!.evidenceRef), "utf8"), /Not run/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a budget that is not reached changes nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-check-"));
  try {
    const [pass] = await runProjectChecks(root, [check("pass", [process.execPath, "-e", "process.stdout.write('ok')"])], { totalTimeoutMs: 60_000 });
    assert.equal(pass!.status, "PASS");
  } finally { await rm(root, { recursive: true, force: true }); }
});
