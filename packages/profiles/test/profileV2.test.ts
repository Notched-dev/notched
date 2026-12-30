import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUILT_IN_LIBRARY_DIR,
  compileEdition,
  compileProfileEdition,
  compileV1Intensity,
  hashProfilePackage,
  listLibrary,
  parseCondition,
  validateProfilePackage,
  validateProfilePackageV2,
  type ProfilePackage,
  type ProfilePackageV2,
} from "../src/index.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const load = (name: string): ProfilePackageV2 => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
const core = (): ProfilePackage => JSON.parse(readFileSync(join(BUILT_IN_LIBRARY_DIR, "retired", "core-1.0.json"), "utf8"));
const errorsOf = (value: unknown) => validateProfilePackageV2(value).errors.join("\n");

test("the Bug Hunter and Safe Refactor examples validate and hash", () => {
  for (const name of ["bug-hunter-1.0", "safe-refactor-1.0"]) {
    const result = validateProfilePackageV2(load(name));
    assert.equal(result.valid, true, result.errors.join("\n"));
    assert.match(result.packageHash!, /^sha256:[0-9a-f]{64}$/);
  }
});

test("the hash covers every field, sealed commitments included", () => {
  const base = load("bug-hunter-1.0");
  const changed = structuredClone(base);
  (changed.prompts!["root-cause-judge"] as { sealed: { sha256: string } }).sealed.sha256 = `sha256:${"0".repeat(64)}`;
  assert.notEqual(validateProfilePackageV2(base).packageHash, validateProfilePackageV2(changed).packageHash);
});

test("pinning a model or sealing a prompt is for Notched's Official Profiles only", () => {
  const open = load("bug-hunter-1.0");
  open.metadata!.publisherId = "community";
  const errors = errorsOf(open);
  assert.match(errors, /pins a model, but only Notched's Official Profiles may pin models/);
  assert.match(errors, /is sealed, but only Notched's Official Profiles may seal prompts/);
  const both = load("bug-hunter-1.0");
  (both.blocks.cause as { model: unknown }).model = { kind: "strong", prefer: "a/b", pinned: "a/b" };
  assert.match(errorsOf(both), /may prefer or pin a model, not both/);
});

test("unknown block types, rules, condition words, and keys are rejected", () => {
  const unknownType = load("safe-refactor-1.0");
  (unknownType.blocks as Record<string, unknown>).magic = { type: "wizard" };
  assert.match(errorsOf(unknownType), /unknown type 'wizard'/);

  const unknownRule = load("safe-refactor-1.0");
  (unknownRule.blocks.watch as { rules: Record<string, unknown> }).rules["be-nice"] = "block";
  assert.match(errorsOf(unknownRule), /unknown rule 'be-nice'/);

  const unknownWhen = load("bug-hunter-1.0");
  unknownWhen.editions[1]!.onStop[1] = { block: "cause", when: "moon.isFull" };
  assert.match(errorsOf(unknownWhen), /unknown condition 'moon.isFull'/);

  const extraKey = load("bug-hunter-1.0") as unknown as Record<string, unknown>;
  extraKey.flow = {};
  assert.match(errorsOf(extraKey), /unknown field 'flow'/);
});

test("blocks run only at their own moment; the gate is last and unconditional", () => {
  const wrongMoment = load("bug-hunter-1.0");
  wrongMoment.editions[0]!.onPrompt.push("checks");
  assert.match(errorsOf(wrongMoment), /block 'checks' \(checks\) runs at the stop moment, not prompt/);

  const gateNotLast = load("bug-hunter-1.0");
  gateNotLast.editions[0]!.onStop = ["gate", "checks"];
  assert.match(errorsOf(gateNotLast), /the gate must be the last block in onStop/);

  const noGate = load("bug-hunter-1.0");
  noGate.editions[0]!.onStop = ["checks"];
  assert.match(errorsOf(noGate), /onStop must end with a gate block/);

  const conditionalGate = load("bug-hunter-1.0");
  conditionalGate.editions[0]!.onStop = ["checks", { block: "gate", when: "checks.passed" }];
  assert.match(errorsOf(conditionalGate), /the gate always runs; it cannot have a condition/);

  const checksBeforeChecks = load("bug-hunter-1.0");
  checksBeforeChecks.editions[1]!.onStop = [{ block: "cause", when: "checks.passed" }, "checks", "gate"];
  assert.match(errorsOf(checksBeforeChecks), /'checks.passed' needs a checks block earlier in onStop/);
});

test("every referenced prompt and block must be defined, and ids are unique", () => {
  const missingPrompt = load("bug-hunter-1.0");
  delete missingPrompt.prompts!.skeptic;
  assert.match(errorsOf(missingPrompt), /uses prompt 'skeptic', which the package does not define/);

  const missingBlock = load("bug-hunter-1.0");
  missingBlock.editions[0]!.onTool = ["guard"];
  assert.match(errorsOf(missingBlock), /names block 'guard', which the package does not define/);

  const duplicateEdition = load("bug-hunter-1.0");
  duplicateEdition.editions[1]!.id = "standard";
  assert.match(errorsOf(duplicateEdition), /Duplicate edition id 'standard'/);

  const duplicatePersona = load("bug-hunter-1.0");
  (duplicatePersona.blocks.plan as { members: Array<{ persona: string }> }).members[1]!.persona = "reproducer";
  assert.match(errorsOf(duplicatePersona), /persona 'reproducer' twice/);

  const twiceInMoment = load("bug-hunter-1.0");
  twiceInMoment.editions[0]!.onTool = ["watch", "watch"];
  assert.match(errorsOf(twiceInMoment), /lists block 'watch' twice in onTool/);
});

test("variantOf is a research label with a bounded list of changed paths", () => {
  const variant = load("bug-hunter-1.0");
  variant.id = "bug-hunter-two-skeptics";
  variant.variantOf = { id: "bug-hunter", version: "1.0", changed: ["blocks.plan.members"] };
  assert.equal(validateProfilePackageV2(variant).valid, true, errorsOf(variant));
  variant.variantOf = { id: "bug-hunter", version: "1.0", changed: [] };
  assert.match(errorsOf(variant), /variantOf changed must list 1 to 20 package paths/);
});

test("conditions parse from the fixed vocabulary only", () => {
  assert.deepEqual(parseCondition("attempt < 3"), { kind: "attempt-below", limit: 3 });
  assert.deepEqual(parseCondition("supervisor.flagged(test-disabled)"), { kind: "supervisor.flagged", rule: "test-disabled" });
  assert.deepEqual(parseCondition("files.changed(src/**/*.ts)"), { kind: "files.changed", glob: "src/**/*.ts" });
  assert.equal(parseCondition("attempt < 0"), undefined);
  assert.equal(parseCondition("supervisor.flagged(made-up)"), undefined);
  assert.equal(parseCondition("files.changed(../secret)"), undefined);
  assert.equal(parseCondition("checks.passed && triage.changeRequested"), undefined);
});

test("an edition compiles to a graph: nodes per moment in order, chained edges, conditions, resolved prompts and models", () => {
  const graph = compileEdition(load("bug-hunter-1.0"), "strict");
  assert.equal(graph.format, "notched.profile/2");
  assert.deepEqual(graph.nodes.map((node) => node.id), ["prompt.0.triage", "prompt.1.plan", "prompt.2.guide", "tool.0.watch", "stop.0.checks", "stop.1.cause", "stop.2.gate"]);
  assert.deepEqual(graph.entry, { prompt: "prompt.0.triage", tool: "tool.0.watch", stop: "stop.0.checks" });
  assert.deepEqual(graph.edges, [
    { from: "prompt.0.triage", to: "prompt.1.plan" },
    { from: "prompt.1.plan", to: "prompt.2.guide" },
    { from: "stop.0.checks", to: "stop.1.cause" },
    { from: "stop.1.cause", to: "stop.2.gate" },
  ]);
  const plan = graph.nodes.find((node) => node.blockId === "plan")!;
  assert.deepEqual(plan.when, { kind: "triage.changeRequested" });
  assert.equal(plan.members?.length, 2);
  assert.match((plan.members![0]!.prompt as { text: string }).text, /a test that fails because of the bug/);
  assert.deepEqual(plan.members![1]!.model, { kind: "balanced", prefer: "google/gemini-3.1-flash-lite" });
  const cause = graph.nodes.find((node) => node.blockId === "cause")!;
  assert.deepEqual(cause.model, { kind: "strong", pinned: "anthropic/claude-sonnet-5" });
  assert.deepEqual(cause.prompt, { id: "root-cause-judge", sealed: { ref: "notched:bug-hunter/root-cause-judge@1", sha256: "sha256:9f2c1a0e5b7d4c3e8a6f1b2d0c9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e" } });
  assert.deepEqual(graph.nodes.find((node) => node.blockId === "watch")!.rules, { "repeat-without-change": { limit: 3 }, "test-disabled": { action: "block" }, "check-changed": { action: "block" } });
  assert.ok(graph.nodes.every((node) => node.mandatory));
});

test("v1 still validates and hashes exactly as before, and its intensities map to today's behaviour", () => {
  const profile = core();
  const before = hashProfilePackage(profile);
  assert.equal(validateProfilePackage(profile).packageHash, before, "v1 hashing is unchanged");

  const standard = compileV1Intensity(profile, "standard");
  assert.equal(standard.format, "notched.profile/1");
  assert.deepEqual(standard.nodes.map((node) => `${node.moment}:${node.type}:${node.builtin ?? "-"}`), [
    "prompt:council:council-config",
    "tool:supervisor-rules:supervisor-default-rules",
    "stop:checks:project-checks",
    "stop:gate:-",
  ]);
  assert.equal(standard.nodes[0]!.settings.requirements, "guidance", "Standard's advisory to-dos are guidance");

  const strict = compileProfileEdition(profile, "strict");
  assert.deepEqual(strict.nodes.filter((node) => node.moment === "stop").map((node) => `${node.type}:${node.builtin ?? "-"}`), ["checks:project-checks", "evaluator:claims-review", "gate:-"]);
  assert.equal(strict.nodes.find((node) => node.builtin === "claims-review")!.settings.blocks, "unknown", "Strict blocks on unverified claims");
  assert.equal(strict.nodes[0]!.settings.requirements, "required");

  const light = compileV1Intensity(profile, "light");
  assert.deepEqual(light.nodes.map((node) => node.type), ["checks", "gate"]);
});

test("a v1 role the format cannot place becomes an unsupported node a runtime can refuse", () => {
  const profile = core();
  profile.intensityVariants[0]!.steps.push({ id: "extra-judge", role: "evaluator", instruction: "Judge.", mandatory: true, requiredCapabilities: [] });
  const graph = compileV1Intensity(profile, profile.intensityVariants[0]!.id);
  const node = graph.nodes.find((item) => item.blockId === "extra-judge")!;
  assert.equal(node.type, "unsupported");
  assert.equal(node.role, "evaluator");
  assert.equal(node.mandatory, true);
});

test("the library lists v1 and v2 side by side; entries stays v1 for today's runtime", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "notched-v2-library-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "library"));
  copyFileSync(join(FIXTURES, "bug-hunter-1.0.json"), join(root, "library", "bug-hunter-1.0.json"));
  copyFileSync(join(FIXTURES, "safe-refactor-1.0.json"), join(root, "library", "safe-refactor-1.0.json"));
  const broken = load("safe-refactor-1.0");
  broken.id = "broken";
  broken.defaultEditionId = "nope";
  writeFileSync(join(root, "library", "broken.json"), JSON.stringify(broken));

  const listing = await listLibrary({ libraryDir: join(root, "library") });
  assert.deepEqual(listing.entries.map((entry) => entry.profileId).sort(), ["core", "core", "general", "general"]);
  // Built-ins (the v2 starters among them) come first, then what was installed.
  const installed = (entries: Array<{ source: string; profileId: string }>) => entries.filter((entry) => entry.source === "installed").map((entry) => entry.profileId);
  assert.deepEqual(installed(listing.v2Entries).sort(), ["bug-hunter", "safe-refactor"]);
  assert.deepEqual(installed(listing.all), ["bug-hunter", "safe-refactor"]);
  assert.ok(listing.all.findIndex((entry) => entry.source === "installed") > listing.all.map((entry) => entry.source).lastIndexOf("built-in"), "built-ins list before installed ones");
  assert.ok(listing.v2Entries.some((entry) => entry.source === "built-in" && entry.profileId === "bugfix-proof-first"), "the starter Profiles are built in");
  assert.equal(listing.invalid.length, 1);
  assert.match(listing.invalid[0]!.errors.join(" "), /defaultEditionId must name a declared edition/);

  const bugHunter = listing.v2Entries.find((entry) => entry.profileId === "bug-hunter")!;
  assert.equal(bugHunter.format, "notched.profile/2");
  assert.equal(bugHunter.defaultIntensityId, "standard");
  const strict = bugHunter.intensities.find((edition) => edition.id === "strict")!;
  assert.equal(strict.editionId, "notched/bug-hunter-general-strict");
  assert.equal(strict.editionName, "Bug Hunter · General · Notch 3");
  assert.deepEqual(strict.steps.map((step) => step.role), ["triage", "council", "agent-guidance", "supervisor-rules", "checks", "evaluator", "gate"]);
  assert.equal(strict.steps.find((step) => step.id === "checks")!.settings!.required, '["test"]');
});
