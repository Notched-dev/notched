import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RUN_SCHEMA, type InterceptedRun, type RunSetup } from "@notched/adapter-claude-code";
import { listLibrary, validateProfilePackageV2 } from "@notched/profiles";
import { assertStoredReceipt, limitationTexts } from "./storedReceipt.js";
import { writeEndingReceipt } from "../src/endingReceipt.js";
import { INTERCEPT_PROFILE } from "../src/gate.js";

interface Scratch {
  projectRoot: string;
  stateDir: string;
  library: { libraryDir: string };
}

async function withScratch(fn: (scratch: Scratch) => Promise<void>): Promise<void> {
  const projectRoot = mkdtempSync(join(tmpdir(), "notched-edge-ending-"));
  const libraryDir = mkdtempSync(join(tmpdir(), "notched-edge-ending-lib-"));
  try {
    await fn({ projectRoot, stateDir: join(projectRoot, ".notched", "claude-code"), library: { libraryDir } });
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
    rmSync(libraryDir, { recursive: true, force: true });
  }
}

function interceptedRun(over: Partial<InterceptedRun> = {}): InterceptedRun {
  return {
    schema: RUN_SCHEMA,
    runId: "run-ending-edge",
    flowId: "flow-ending-edge",
    sessionId: "s",
    status: "active",
    startedAt: "2026-01-01T00:00:00.000Z",
    prompt: { sha256: "a".repeat(64), length: 42 },
    ...over,
  };
}

const read = (scratch: Scratch, path: string) => JSON.parse(readFileSync(join(scratch.projectRoot, path), "utf8"));

test("ending receipt: a run that already has a receipt keeps it and nothing new is written", async () => {
  await withScratch(async (scratch) => {
    const run = interceptedRun({ gate: { blocks: 1, lastVerdict: "FAIL", reasons: [], receiptPath: ".notched/claude-code/receipts/x.attempt-1.receipt.json" } });
    const result = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run, reason: "session-ended", library: scratch.library });
    assert.deepEqual(result, { receiptPath: ".notched/claude-code/receipts/x.attempt-1.receipt.json" });
    assert.equal(existsSync(join(scratch.stateDir, "receipts")), false);
  });
});

test("ending receipt: completedAt is when the run ended, requirements are declared without results, and the verdict is never PASS", async () => {
  await withScratch(async (scratch) => {
    const run = interceptedRun({
      endedAt: "2026-01-01T00:05:00.000Z",
      requirements: [{ id: "req-a", description: "Do a." }],
    });
    const result = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run, reason: "superseded", library: scratch.library, now: () => new Date("2030-01-01T00:00:00.000Z") });
    assert.equal(result.receiptProblem, undefined);
    assert.equal(result.receiptPath, ".notched/claude-code/receipts/run-ending-edge.not-checked.receipt.json", "a project-relative path with forward slashes");
    const envelope = read(scratch, result.receiptPath!);
    assertStoredReceipt(envelope);
    assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "superseded" });
    assert.notEqual(envelope.receipt.gate.verdict, "PASS");
    assert.equal(envelope.receipt.profile.id, INTERCEPT_PROFILE.id);
    assert.equal(JSON.stringify(envelope).includes("2030-01-01"), false, "the run's own end time wins over now()");
    assert.ok(JSON.stringify(envelope).includes("2026-01-01T00:05:00.000Z"));
    assert.ok(JSON.stringify(envelope).includes("req-a"), "the planned requirement is declared");
  });
});

test("ending receipt: without endedAt, now() is the completion time", async () => {
  await withScratch(async (scratch) => {
    const result = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run: interceptedRun(), reason: "session-ended", library: scratch.library, now: () => new Date("2026-01-01T00:09:00.000Z") });
    assert.ok(JSON.stringify(read(scratch, result.receiptPath!)).includes("2026-01-01T00:09:00.000Z"));
  });
});

test("ending receipt: written once; a second ending keeps the first receipt byte for byte", async () => {
  await withScratch(async (scratch) => {
    const first = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run: interceptedRun(), reason: "session-ended", library: scratch.library, now: () => new Date("2026-01-01T00:01:00.000Z") });
    const bytes = readFileSync(join(scratch.projectRoot, first.receiptPath!), "utf8");
    const second = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run: interceptedRun(), reason: "superseded", library: scratch.library, now: () => new Date("2026-01-01T00:02:00.000Z") });
    assert.equal(second.receiptProblem, undefined, "an existing receipt is not a problem");
    assert.equal(second.receiptPath, first.receiptPath);
    assert.equal(readFileSync(join(scratch.projectRoot, second.receiptPath!), "utf8"), bytes);
    assert.equal(readdirSync(join(scratch.stateDir, "receipts")).length, 1);
  });
});

test("ending receipt: a v1 Profile from the library is named exactly; a changed or missing one is a problem, not a receipt naming something else", async () => {
  await withScratch(async (scratch) => {
    const entry = (await listLibrary(scratch.library)).entries[0];
    assert.ok(entry, "the built-in library has a v1 Profile");
    const intensityId = entry!.intensities[0]!.id;
    const chosen = { profileId: entry!.profileId, version: entry!.version, intensityId, packageHash: entry!.packageHash };
    const setup = (profile: typeof chosen): RunSetup => ({ plan: false, supervise: false, gate: true, requirements: "required", profile });

    const named = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run: interceptedRun({ runId: "named", setup: setup(chosen) }), reason: "session-ended", library: scratch.library });
    assert.equal(named.receiptProblem, undefined);
    const envelope = read(scratch, named.receiptPath!);
    assertStoredReceipt(envelope);
    assert.equal(envelope.receipt.profile.id, chosen.profileId);
    assert.equal(envelope.receipt.profile.packageHash, chosen.packageHash);
    assert.equal(envelope.receipt.profile.intensityId, intensityId);

    for (const wrong of [{ ...chosen, packageHash: `sha256:${"0".repeat(64)}` }, { ...chosen, version: "99.0" }]) {
      const runId = `wrong-${wrong.version}`;
      const result = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run: interceptedRun({ runId, setup: setup(wrong) }), reason: "session-ended", library: scratch.library });
      assert.equal(result.receiptPath, undefined);
      assert.match(result.receiptProblem ?? "", /no longer in the library with the same contents/);
      assert.equal(existsSync(join(scratch.stateDir, "receipts", `${runId}.not-checked.receipt.json`)), false);
    }
  });
});

test("ending receipt: a broken state folder is a receiptProblem, never a throw", async () => {
  await withScratch(async (scratch) => {
    writeFileSync(join(scratch.projectRoot, "state-is-a-file"), "x");
    const result = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: join(scratch.projectRoot, "state-is-a-file"), run: interceptedRun(), reason: "session-ended", library: scratch.library });
    assert.equal(result.receiptPath, undefined);
    assert.match(result.receiptProblem ?? "", /could not be written/);
  });
});

const V2 = {
  schemaVersion: "notched.profile/2",
  id: "edge-ending-v2",
  version: "1.0",
  displayName: "Edge Ending v2",
  metadata: { publisherId: "candidate", summary: "Candidate: edge tests." },
  prompts: {},
  blocks: { checks: { type: "checks" }, gate: { type: "gate" } },
  editions: [{ id: "standard", label: "Standard", onPrompt: [], onTool: [], onStop: ["checks", "gate"] }],
  defaultEditionId: "standard",
};

test("a v2 Profile run that ends without a stop gets its receipt, naming its exact package", async () => {
  await withScratch(async (scratch) => {
    assert.deepEqual(validateProfilePackageV2(V2).errors, []);
    writeFileSync(join(scratch.library.libraryDir, "edge-ending-v2-1.0.json"), JSON.stringify(V2));
    const entry = (await listLibrary(scratch.library)).v2Entries.find((item) => item.profileId === V2.id);
    assert.ok(entry);
    const setup: RunSetup = { plan: false, supervise: false, gate: true, requirements: "required", flow: "notched.profile/2", profile: { profileId: V2.id, version: V2.version, intensityId: "standard", packageHash: entry!.packageHash } };
    const result = await writeEndingReceipt({ projectRoot: scratch.projectRoot, stateDir: scratch.stateDir, run: interceptedRun({ setup }), reason: "session-ended", library: scratch.library });
    assert.equal(result.receiptProblem, undefined, result.receiptProblem);
    const envelope = read(scratch, result.receiptPath!);
    assert.equal(envelope.receipt.profile.id, V2.id);
    assert.equal(envelope.receipt.profile.packageHash, entry!.packageHash);
  });
});
