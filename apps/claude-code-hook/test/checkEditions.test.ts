import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setupForEditionV2 } from "@notched/adapter-claude-code";
import { listLibrary } from "@notched/profiles";
import { checkEditions } from "../src/checkEditions.js";

const CANDIDATES = resolve(dirname(fileURLToPath(import.meta.url)), "../../../profiles/stand-ins");

test("--check-editions reports each edition with the same check a prompt gets", async () => {
  const library = mkdtempSync(join(tmpdir(), "notched-check-lib-"));
  const project = mkdtempSync(join(tmpdir(), "notched-check-project-"));
  try {
    for (const name of ["feature-acceptance-first-1.0.json", "bugfix-reproduce-then-diff-1.0.json"]) copyFileSync(join(CANDIDATES, name), join(library, name));
    writeFileSync(join(project, "notched.council.json"), "{}");
    writeFileSync(join(project, "notched.supervisor.json"), "{}");
    const report = await checkEditions(project, { libraryDir: library });
    assert.equal(report.schema, "notched.hook-edition-check/1");
    const find = (profileId: string, editionId: string) => report.editions.find((item) => item.profileId === profileId && item.editionId === editionId);
    assert.equal(find("feature-acceptance-first", "standard")?.runs, true, "a nudge on a rule seen before the action now runs (held until after it)");
    const verified = find("bugfix-reproduce-then-diff", "verified");
    assert.equal(verified?.runs, true, "a supervisor-model block runs as escalation");
    assert.ok(verified!.notes!.some((note) => /Supervisor's model .* looks once/.test(note)));
    assert.ok(report.editions.some((item) => item.profileId === "core"), "built-in editions are reported too");
  } finally {
    rmSync(library, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("a v2 triage block's threshold reaches the run; below 0.5 it cannot run, and the run says what of triage is not used", async () => {
  const library = mkdtempSync(join(tmpdir(), "notched-check-lib-"));
  const project = mkdtempSync(join(tmpdir(), "notched-check-project-"));
  try {
    const pkg = JSON.parse(readFileSync(join(CANDIDATES, "feature-acceptance-first-1.1.json"), "utf8")) as { id: string; version: string; blocks: { triage: { settings: { threshold: number } } } };
    writeFileSync(join(library, "a.json"), JSON.stringify(pkg));
    writeFileSync(join(library, "b.json"), JSON.stringify({ ...pkg, id: "low-threshold", blocks: { ...pkg.blocks, triage: { ...pkg.blocks.triage, settings: { threshold: 0.3 } } } }));
    writeFileSync(join(project, "notched.council.json"), "{}");
    writeFileSync(join(project, "notched.supervisor.json"), "{}");
    const listing = await listLibrary({ libraryDir: library });
    const entry = listing.v2Entries.find((item) => item.profileId === pkg.id)!;
    const setup = setupForEditionV2(entry, "standard", project);
    assert.equal(setup.triageThreshold, 0.8);
    assert.match(setup.notes!.join(" "), /this Profile's triage prompt and model are not used yet\. Its threshold \(0\.8\) replaces the one in Council's settings when triage is set up there/);
    const report = await checkEditions(project, { libraryDir: library });
    const low = report.editions.find((item) => item.profileId === "low-threshold" && item.editionId === "standard");
    assert.equal(low?.runs, false);
    assert.match(low!.reason!, /threshold 0\.3, but Council's triage needs 0\.5 to 1/);
  } finally {
    rmSync(library, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test("a condition before the stop: Council after triage is named; any other cannot run, never ignored", async () => {
  const library = mkdtempSync(join(tmpdir(), "notched-check-lib-"));
  const project = mkdtempSync(join(tmpdir(), "notched-check-project-"));
  try {
    const pkg = JSON.parse(readFileSync(join(CANDIDATES, "feature-acceptance-first-1.1.json"), "utf8")) as { id: string; editions: Array<{ id: string; onPrompt: unknown[] }> };
    writeFileSync(join(library, "a.json"), JSON.stringify(pkg));
    const guarded = { ...pkg, id: "guided-later", editions: pkg.editions.map((edition) => ({ ...edition, onPrompt: edition.onPrompt.map((step) => (step === "guide" ? { block: "guide", when: "attempt < 2" } : step)) })) };
    writeFileSync(join(library, "b.json"), JSON.stringify(guarded));
    writeFileSync(join(project, "notched.council.json"), "{}");
    writeFileSync(join(project, "notched.supervisor.json"), "{}");
    const report = await checkEditions(project, { libraryDir: library });
    const plain = report.editions.find((item) => item.profileId === pkg.id && item.editionId === "standard")!;
    assert.equal(plain.runs, true);
    assert.ok(plain.notes!.some((note) => /Council plans unless triage is confident the prompt asks for none/.test(note)));
    const later = report.editions.find((item) => item.profileId === "guided-later" && item.editionId === "standard")!;
    assert.equal(later.runs, false);
    assert.match(later.reason!, /has a condition \(attempt < 2\) that the Claude Code hook cannot check when a prompt arrives: there it knows only 'triage\.changeRequested', on a council block/);
  } finally {
    rmSync(library, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});
