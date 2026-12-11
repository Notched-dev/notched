import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HOOK_EXIT, RunStore, listResearchCaptures, purgeExpiredResearch, researchStore, runHook, writeResearchCapture, type CaptureInput } from "@notched/adapter-claude-code";
import { createCoreStopGate } from "../src/gate.js";

function project(exitCode: number): string {
  const dir = mkdtempSync(join(tmpdir(), "notched-research-"));
  writeFileSync(join(dir, "notched.config.json"), JSON.stringify({
    schemaVersion: "notched.checks/1",
    checks: [{ id: "unit", command: ["node", "-e", `console.log('unit output'); process.exit(${exitCode})`], workingDirectory: ".", timeoutMs: 30000 }],
  }));
  return dir;
}
const prompt = (dir: string) => JSON.stringify({ session_id: "r", hook_event_name: "UserPromptSubmit", cwd: dir, prompt: "change a.ts\nplease" });
const edit = (dir: string) => JSON.stringify({ session_id: "r", hook_event_name: "PostToolUse", cwd: dir, tool_name: "Write", tool_input: { file_path: join(dir, "a.ts") } });
const stop = (dir: string) => JSON.stringify({ session_id: "r", hook_event_name: "Stop", cwd: dir, stop_hook_active: false });

/** Runs `body` with Notched's per-machine folder moved to a fresh one, so the research settings are this test's own. */
async function withHome(body: (home: string) => Promise<void>): Promise<void> {
  const previous = process.env.NOTCHED_HOME;
  const home = mkdtempSync(join(tmpdir(), "notched-research-home-"));
  process.env.NOTCHED_HOME = home;
  try {
    await body(home);
  } finally {
    if (previous === undefined) delete process.env.NOTCHED_HOME;
    else process.env.NOTCHED_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
}

test("research capture is off by default: a gated run keeps nothing outside the project", async () => {
  await withHome(async () => {
    const dir = project(0);
    try {
      const options = { projectRoot: dir, stopGate: createCoreStopGate() };
      await runHook(prompt(dir), options);
      await runHook(edit(dir), options);
      assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.proceed);
      assert.equal(existsSync(researchStore()), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("with capture on for the project, the run's prompt, evidence, and verdicts are kept with an expiry, linked to the receipt", async () => {
  await withHome(async (home) => {
    const dir = project(1);
    const other = project(0);
    try {
      writeFileSync(join(home, "notched.research.json"), JSON.stringify({ schema: "notched.research/1", projects: [dir], keepDays: 7 }));
      const options = { projectRoot: dir, stopGate: createCoreStopGate() };
      const runId = (await runHook(prompt(dir), options)).record!.runId!;
      await runHook(edit(dir), options);
      assert.equal((await runHook(stop(dir), options)).exitCode, HOOK_EXIT.block);

      const listed = await listResearchCaptures();
      assert.equal(listed.length, 1);
      const item = listed[0]!;
      assert.ok("capture" in item);
      const capture = item.capture;
      assert.equal(capture.runId, runId);
      assert.equal(capture.attempt, 1);
      assert.equal(capture.prompt, "change a.ts\nplease");
      assert.equal(capture.verdicts.gate, "FAIL");
      assert.equal(capture.requirementsKind, "none");
      assert.ok(capture.evidence.changedFiles.some((file) => file.endsWith("a.ts")), capture.evidence.changedFiles.join(", "));
      assert.equal(capture.evidence.toolEvents[0]!.tool, "Write");
      assert.equal(capture.evidence.checks[0]!.id, "unit");
      assert.equal(capture.evidence.checks[0]!.status, "FAIL");
      assert.match(capture.evidence.checks[0]!.outputTail, /unit output/);
      assert.equal(Date.parse(capture.keepUntil) - Date.parse(capture.capturedAt), 7 * 86_400_000);

      const run = await new RunStore(join(dir, ".notched", "claude-code")).loadRun(runId);
      const envelope = JSON.parse(readFileSync(join(dir, run!.gate!.receiptPath!), "utf8"));
      assert.equal(capture.receipt.path, run!.gate!.receiptPath);
      assert.equal(capture.receipt.digest, envelope.integrity.digest);
      // The receipt itself is unchanged by capture: still no prompt text.
      assert.doesNotMatch(JSON.stringify(envelope), /change a\.ts/);

      // A project that is not on the list is not captured.
      const otherOptions = { projectRoot: other, stopGate: createCoreStopGate() };
      await runHook(prompt(other), otherOptions);
      await runHook(edit(other), otherOptions);
      await runHook(stop(other), otherOptions);
      assert.equal((await listResearchCaptures()).length, 1);
      assert.equal(readdirSync(researchStore()).filter((name) => name.endsWith(".prompt.json")).length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });
});

test("invalid research settings capture nothing and say why in the stop's reasons", async () => {
  await withHome(async (home) => {
    const dir = project(1);
    try {
      writeFileSync(join(home, "notched.research.json"), JSON.stringify({ schema: "notched.research/1", projects: "some", keepDays: 0 }));
      const options = { projectRoot: dir, stopGate: createCoreStopGate() };
      await runHook(prompt(dir), options);
      await runHook(edit(dir), options);
      const result = await runHook(stop(dir), options);
      assert.match(result.stderr!, /Research capture is not on: .*notched\.research\.json is invalid/);
      assert.equal(existsSync(researchStore()), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("expired captures are deleted; unexpired ones and files without an expiry stay", async () => {
  await withHome(async (home) => {
    writeFileSync(join(home, "notched.research.json"), JSON.stringify({ schema: "notched.research/1", projects: "all", keepDays: 1 }));
    const input: CaptureInput = {
      runId: "11111111-2222-3333-4444-555555555555",
      attempt: 1,
      profile: { id: "p", version: "1.0", intensityId: "i", packageHash: `sha256:${"0".repeat(64)}` },
      requirementsKind: "none",
      requirements: [],
      claims: [],
      evidence: { changedFiles: [], diff: "", diffTruncated: false, checks: [], toolEvents: [] },
      verdicts: { gate: "PASS", evaluators: [] },
      receipt: { path: "r.json", digest: `sha256:${"1".repeat(64)}` },
    };
    const at = new Date("2026-12-01T00:00:00.000Z");
    const written = await writeResearchCapture(home, input, at);
    assert.ok(written.path);
    writeFileSync(join(researchStore(), "notes.json"), "{}");
    assert.deepEqual((await purgeExpiredResearch(process.env, new Date("2026-12-01T12:00:00.000Z"))).deleted, []);
    assert.deepEqual((await purgeExpiredResearch(process.env, new Date("2026-12-02T00:00:00.000Z"))).deleted, [written.path]);
    assert.ok(existsSync(join(researchStore(), "notes.json")));
    // A later capture purges expired ones on its own.
    const again = await writeResearchCapture(home, { ...input, attempt: 2 }, at);
    await writeResearchCapture(home, { ...input, attempt: 3 }, new Date("2026-12-05T00:00:00.000Z"));
    assert.equal(existsSync(again.path!), false);
  });
});
