import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadLiveRuns } from "../src/liveRuns.js";
import { readRunSummaries } from "../src/usage.js";
import { scratchProject, scratchWorld, writeRun, type Scratch } from "./harness.js";

// A finished run is read once; the next Home load reuses its summary until one of its files changes.
let world: Scratch;
let project: string;
const FIXED = new Date("2026-01-01T00:00:00Z");
const runFile = (runId: string) => join(project, ".notched", "claude-code", "runs", `${runId}.json`);

/** Unreadable content with the same size and date: only a fresh read would notice. */
function scramble(path: string): void {
  writeFileSync(path, "x".repeat(statSync(path).size));
  utimesSync(path, FIXED, FIXED);
}

before(() => {
  world = scratchWorld();
  project = scratchProject(world, "reuse");
  mkdirSync(join(project, ".git")); // marks the project root, as the live view needs
});
after(() => world.restore());

test("a finished run is not read again and shows the same summary", async () => {
  const done = await writeRun(project, "s1", { startedAt: new Date(Date.now() - 60_000), receipt: "PASS", gate: { blocks: 0, lastVerdict: "PASS", reasons: [] } });
  utimesSync(runFile(done.runId), FIXED, FIXED);
  const first = await readRunSummaries(project);
  scramble(runFile(done.runId));
  const second = await readRunSummaries(project);
  assert.deepEqual(second.runs, first.runs);
  assert.deepEqual(second.invalid, []);
});

test("new runs, unfinished runs and changed files are read again", async () => {
  const running = await writeRun(project, "s2", { startedAt: new Date(), active: true });
  utimesSync(runFile(running.runId), FIXED, FIXED);
  const before = await readRunSummaries(project);
  assert.ok(before.runs.some((run) => run.runId === running.runId), "a new run appears");
  scramble(runFile(running.runId));
  assert.equal((await readRunSummaries(project)).invalid.length, 1, "an unfinished run is read every time");

  const changed = await writeRun(project, "s3", { startedAt: new Date(), receipt: "PASS", gate: { blocks: 0, lastVerdict: "PASS", reasons: [] } });
  const summary = async () => (await readRunSummaries(project)).runs.find((run) => run.runId === changed.runId)!;
  const original = await summary();
  assert.equal(original.receiptValid, true);
  const receipt = join(project, original.receiptPath!);
  writeFileSync(receipt, readFileSync(receipt, "utf8").replace('"PASS"', '"FAIL"'));
  assert.equal((await summary()).receiptValid, false, "an edited receipt is verified again");
});

test("the live view Home reads for blocked actions reuses finished runs too", async () => {
  const done = await writeRun(project, "s4", { startedAt: new Date(Date.now() - 30_000) });
  // The live view wants the prompt fingerprint in its full form, which the shared helper leaves short.
  writeFileSync(runFile(done.runId), readFileSync(runFile(done.runId), "utf8").replace("0".repeat(64), `sha256:${"0".repeat(64)}`));
  utimesSync(runFile(done.runId), FIXED, FIXED);
  const listed = async () => {
    const live = await loadLiveRuns(project);
    return [...live.sessions.flatMap((session) => session.runs), ...live.unlistedRuns].some((run) => run.runId === done.runId);
  };
  assert.equal(await listed(), true);
  scramble(runFile(done.runId));
  assert.equal(await listed(), true, "line " + (await loadLiveRuns(project)).skipped.files + " skipped, " + (await loadLiveRuns(project)).totals.runs + " runs");
});
