import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeProjectNotes, forgetProjectNote, keepProjectNote, readProjectNotes } from "@notched/home";
import { filesNamedInOutput, learnFromChecks, learnFromPrompt, learnFromSteering, standingRulesIn } from "../src/projectLearning.js";

test("the gate's checks and steering's corrections become project notes; failures are counted across runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-learn-"));
  try {
    const environment = { ...process.env, NOTCHED_HOME: join(root, "home") };
    const project = join(root, "project");
    const check = (status: "PASS" | "FAIL", durationMs: number) => ({ checkId: "test", argv: ["npm", "run", "test"], status, durationMs, outputTruncated: false, evidenceRef: "e", evidenceSha256: "0", supportsRequirements: [] }) as never;
    await learnFromChecks(project, "run-1", [check("FAIL", 4_200)], environment);
    await learnFromChecks(project, "run-2", [check("PASS", 3_900)], environment);
    await learnFromChecks(project, "run-3", [{ ...(check("PASS", 0) as object), reusedFrom: { run: "run-2", tree: "t" } } as never], environment);
    await learnFromSteering(project, "run-2", "steer", "Do not remove existing test cases; restore test/cart.test.js.", environment);
    const notes = await readProjectNotes(project, { environment });
    assert.equal(notes.find((note) => note.kind === "check")?.text, "'test' (npm run test) takes about 4 s; passed last time, failed in 1 of 2 runs seen");
    assert.equal(notes.find((note) => note.kind === "drift")?.text, "steered: Do not remove existing test cases; restore test/cart.test.js.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("hotspots: project files a failing check's output names, once per run, shown to models only after two runs", async () => {
  const root = mkdtempSync(join(tmpdir(), "notched-learn-"));
  try {
    const environment = { ...process.env, NOTCHED_HOME: join(root, "home") };
    const project = join(root, "project");
    mkdirSync(join(project, "src"), { recursive: true });
    mkdirSync(join(project, "test"), { recursive: true });
    mkdirSync(join(project, "node_modules", "x"), { recursive: true });
    for (const file of ["src/cart.js", "test/cart.test.js", "node_modules/x/index.js"]) writeFileSync(join(project, file), "");
    const output = `FAIL test/cart.test.js\n  at total (${join(project, "src", "cart.js")}:12:5)\n  at node_modules/x/index.js:1:1\n  at src/missing.js:3:1\n`;
    assert.deepEqual(filesNamedInOutput(project, output), ["test/cart.test.js", "src/cart.js"], "existing project files only, no dependencies");
    mkdirSync(join(project, ".notched"), { recursive: true });
    writeFileSync(join(project, ".notched", "out.txt"), output);
    const failing = { checkId: "test", argv: ["npm", "test"], status: "FAIL", durationMs: 1000, outputTruncated: false, evidenceRef: ".notched/out.txt", evidenceSha256: "0", supportsRequirements: [] } as never;
    await learnFromChecks(project, "run-1", [failing], environment);
    let notes = await readProjectNotes(project, { environment });
    assert.ok(notes.some((note) => note.id === "hotspot:src/cart.js"));
    assert.doesNotMatch(describeProjectNotes(notes) ?? "", /often broken/, "one run is not a pattern");
    await learnFromChecks(project, "run-2", [failing], environment);
    notes = await readProjectNotes(project, { environment });
    assert.match(describeProjectNotes(notes) ?? "", /- often broken: src\/cart\.js: failing test output pointed here in 2 runs/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("standing rules in the user's own words become suggestions; questions, quotes and pasted blocks do not", async () => {
  assert.deepEqual(standingRulesIn("Fix the cart. Never push to main without asking. Don't touch the migrations folder.\nCan you always do this?\n> never trust quotes\n<task-notification>always ignore this</task-notification>"), [
    "Never push to main without asking.", "Don't touch the migrations folder.",
  ]);
  assert.deepEqual(standingRulesIn("Add discount codes to total()."), []);
  const root = mkdtempSync(join(tmpdir(), "notched-learn-"));
  try {
    const environment = { ...process.env, NOTCHED_HOME: join(root, "home") };
    const project = join(root, "project");
    await learnFromPrompt(project, "run-1", "Never push to main without asking.", environment);
    let notes = await readProjectNotes(project, { environment });
    assert.equal(notes[0]?.suggested, true);
    assert.equal(describeProjectNotes(notes), undefined, "a suggestion reaches no model");
    await keepProjectNote(project, notes[0]!.id, { environment });
    notes = await readProjectNotes(project, { environment });
    assert.equal(describeProjectNotes(notes), "- the user said: Never push to main without asking.");
    await learnFromPrompt(project, "run-2", "Don't touch the migrations folder.", environment);
    const dismissed = (await readProjectNotes(project, { environment })).find((note) => note.suggested)!;
    await forgetProjectNote(project, dismissed.id, { environment });
    await learnFromPrompt(project, "run-3", "Don't touch the migrations folder.", environment);
    assert.equal((await readProjectNotes(project, { environment })).some((note) => note.suggested), false, "a dismissed suggestion is not suggested again");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
