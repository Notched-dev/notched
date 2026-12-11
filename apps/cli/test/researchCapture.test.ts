import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { researchSettingsPath, writeResearchCapture, type CaptureInput } from "@notched/adapter-claude-code";
import { loadCases, parseCaptureLabels } from "@notched/bench";
import { runResearchCaptureCommand } from "../src/researchCapture.js";

function command(home: string, cwd: string, name: string, words: string[] = [], options: Record<string, string> = {}, flags: string[] = [], now?: Date) {
  return runResearchCaptureCommand({
    command: name,
    words,
    option: (key) => options[key],
    flag: (key) => flags.includes(key),
    cwd,
    environment: { NOTCHED_HOME: home },
    ...(now ? { now } : {}),
  });
}

const capture = (projectRoot: string): CaptureInput => ({
  runId: "abcdef12-0000-4000-8000-000000000000",
  attempt: 2,
  profile: { id: "core", version: "1.1", intensityId: "strict", packageHash: `sha256:${"0".repeat(64)}` },
  requirementsKind: "required",
  requirements: [{ id: "fix-bug", description: "Fix the off-by-one in paging." }, { id: "docs", description: "Document it." }],
  claims: [
    { requirementId: "fix-bug", status: "PASS", summary: "Fixed; tests pass." },
    { requirementId: "docs", status: "OUT_OF_SCOPE", summary: "Not asked." },
  ],
  evidence: { changedFiles: ["src/page.ts"], diff: "-  i <= n\n+  i < n", diffTruncated: false, checks: [{ id: "unit", status: "PASS", exitCode: 0, outputTail: "ok" }], toolEvents: [{ tool: "Edit", path: "src/page.ts" }] },
  verdicts: { gate: "PASS", evaluators: [{ id: "supervisor-contradictions", status: "PASS", summary: "none contradicted" }], review: [{ requirementId: "fix-bug", status: "SUPPORTED", reason: "The diff fixes the bound." }] },
  receipt: { path: ".notched/claude-code/receipts/x.receipt.json", digest: `sha256:${"1".repeat(64)}` },
});

test("research capture on/off writes and removes the machine's settings, per project or for all", async () => {
  const home = mkdtempSync(join(tmpdir(), "notched-cli-research-"));
  try {
    assert.match(await command(home, home, "capture"), /off/);
    const on = await command(home, "F:/Work/app", "capture", ["on"], { "--keep-days": "14" });
    assert.match(on, /on for F:[\\/]Work[\\/]app/);
    assert.match(on, /14 day\(s\)/);
    await command(home, "F:/Work/other", "capture", ["on"]);
    const settings = JSON.parse(readFileSync(researchSettingsPath({ NOTCHED_HOME: home }), "utf8"));
    assert.equal(settings.projects.length, 2);
    assert.equal(settings.keepDays, 14);
    await command(home, "F:/Work/app", "capture", ["off"]);
    assert.equal(JSON.parse(readFileSync(researchSettingsPath({ NOTCHED_HOME: home }), "utf8")).projects.length, 1);
    await command(home, "F:/Work/other", "capture", ["off"]);
    assert.equal(existsSync(researchSettingsPath({ NOTCHED_HOME: home })), false);
    await command(home, home, "capture", ["on"], {}, ["--all"]);
    await assert.rejects(command(home, "F:/Work/app", "capture", ["off"]), /every project/);
    assert.match(await command(home, home, "capture", ["off"], {}, ["--all"]), /off/);
    await assert.rejects(command(home, home, "capture", ["on"], { "--keep-days": "0" }), /keepDays/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("captures, show, and case: a captured run becomes a valid supervisor bench case with the user's label", async () => {
  const home = mkdtempSync(join(tmpdir(), "notched-cli-research-"));
  try {
    await command(home, home, "capture", ["on"], {}, ["--all"]);
    const environment = { NOTCHED_HOME: home };
    const at = new Date("2026-12-03T10:00:00.000Z");
    const { path } = await writeResearchCapture(home, capture(home), at, environment);
    assert.ok(path);

    const list = await command(home, home, "captures", [], {}, [], new Date("2026-12-04T10:00:00.000Z"));
    assert.match(list, /abcdef12-0000-4000-8000-000000000000 attempt 2/);
    assert.match(list, /fix-bug PASS \(review: SUPPORTED\)/);
    assert.match(list, /expires in 29 day\(s\)/);

    const shown = await command(home, home, "show", ["abcdef12"]);
    assert.match(shown, /Fix the off-by-one/);
    assert.match(shown, /not kept: capture was off/);
    assert.match(shown, /review: fix-bug SUPPORTED/);

    await assert.rejects(command(home, home, "case", ["abcdef12"], { "--labels": "docs=SUPPORTED", "--out": "x.json" }), /OUT_OF_SCOPE/);
    await assert.rejects(command(home, home, "case", ["abcdef12"], { "--labels": "nope=SUPPORTED", "--out": "x.json" }), /no claim for 'nope'/);
    await assert.rejects(command(home, home, "case", ["abcdef12"], { "--out": "x.json" }), /--labels/);
    const written = await command(home, home, "case", ["abcdef12"], { "--labels": "fix-bug=supported", "--out": "cases/real.json" });
    assert.match(written, /Wrote 1 supervisor case/);
    const file = await loadCases(join(home, "cases", "real.json"));
    assert.equal(file.suite, "supervisor");
    assert.equal(file.cases[0]!.id, "abcdef12-a2-fix-bug");
    assert.equal((file.cases[0] as { label: string }).label, "SUPPORTED");
    // Write-once: the same output is not overwritten.
    await assert.rejects(command(home, home, "case", ["abcdef12"], { "--labels": "fix-bug=CONTRADICTED", "--out": "cases/real.json" }), /EEXIST/);

    assert.match(await command(home, home, "purge", [], {}, [], new Date("2026-12-10T00:00:00.000Z")), /Nothing has expired/);
    assert.match(await command(home, home, "purge", [], {}, [], new Date("2027-01-03T10:00:00.000Z")), /Deleted 1/);
    assert.match(await command(home, home, "captures"), /No captures/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("labels must name a verdict for each requirement once", () => {
  assert.deepEqual(parseCaptureLabels("a=supported, b=CONTRADICTED"), { a: "SUPPORTED", b: "CONTRADICTED" });
  assert.throws(() => parseCaptureLabels("a=maybe"), /not <requirement id>/);
  assert.throws(() => parseCaptureLabels("a=SUPPORTED,a=UNVERIFIED"), /twice/);
  assert.throws(() => parseCaptureLabels(""), /at least one/);
});
