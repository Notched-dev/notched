import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkVariantOf, compileEdition, diffProfilePackages, parseGuardCheck, validateProfilePackageV2, type ProfilePackageV2 } from "../src/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(HERE, "fixtures");
const CANDIDATES = join(HERE, "..", "..", "..", "profiles", "stand-ins");
const load = (name: string): ProfilePackageV2 => JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
const candidate = (name: string): ProfilePackageV2 => JSON.parse(readFileSync(join(CANDIDATES, `${name}.json`), "utf8"));
const errorsOf = (value: unknown) => validateProfilePackageV2(value).errors.join("\n");

/** A small open package to vary in each test. */
function base(): ProfilePackageV2 {
  return {
    schemaVersion: "notched.profile/2",
    id: "probe",
    version: "1.0",
    displayName: "Probe",
    prompts: { judge: { text: "Judge the diff." } },
    blocks: {
      checks: { type: "checks" },
      review: { type: "evaluator", prompt: "judge", model: "strong", settings: { blocks: "never" } },
      deps: { type: "guard", checks: ["dependencies-unchanged", "files-unchanged(src/api/**)"] },
      watch: { type: "supervisor-rules", rules: { "check-changed": "ask" } },
      gate: { type: "gate" },
    },
    editions: [
      { id: "standard", label: "Standard", onPrompt: [], onTool: ["watch"], onStop: ["checks", "review", "deps", "gate"] },
      {
        id: "strict",
        label: "Strict",
        onPrompt: [],
        onTool: ["watch"],
        onStop: ["checks", { block: "review", settings: { blocks: "fail" } }, { block: "deps", when: "checks.passed", settings: { blocks: "fail" } }, "gate"],
        budgets: { perStop: { maxSeconds: 120 } },
      },
    ],
    defaultEditionId: "standard",
    budgets: { perStop: { maxTokens: 9000, maxSeconds: 60 } },
  } as unknown as ProfilePackageV2;
}

test("one block can report in Standard and block in Strict through per-edition settings", () => {
  const profile = base();
  assert.equal(errorsOf(profile), "");
  const standard = compileEdition(profile, "standard").nodes.find((node) => node.blockId === "review")!;
  const strict = compileEdition(profile, "strict").nodes.find((node) => node.blockId === "review")!;
  assert.deepEqual(standard.settings, { blocks: "never" });
  assert.deepEqual(strict.settings, { blocks: "fail" });
});

test("per-edition settings are checked against the block type", () => {
  const profile = base();
  (profile.editions[1]!.onStop as unknown[])[1] = { block: "review", settings: { blocks: "sometimes" } };
  assert.match(errorsOf(profile), /blocks must be 'never', 'fail', or 'unknown'/);
  (profile.editions[1]!.onStop as unknown[])[1] = { block: "review", settings: { threshold: 0.5 } };
  assert.match(errorsOf(profile), /unknown field 'threshold'/);
  (profile.editions[1]!.onStop as unknown[])[1] = { block: "review" };
  assert.match(errorsOf(profile), /must be a block id or \{ block, when\?, settings\? \}/);
});

test("guards: a fixed vocabulary of checks Notched runs itself, without a model", () => {
  assert.deepEqual(parseGuardCheck("no-new-files(migrations/**)"), { kind: "no-new-files", glob: "migrations/**" });
  assert.equal(parseGuardCheck("run(npm audit)"), undefined, "no custom commands");
  assert.equal(parseGuardCheck("files-unchanged(../secrets)"), undefined);
  const node = compileEdition(base(), "standard").nodes.find((item) => item.blockId === "deps")!;
  assert.deepEqual(node.guards, [{ kind: "dependencies-unchanged" }, { kind: "files-unchanged", glob: "src/api/**" }]);
  assert.equal(node.model, undefined);
  const profile = base();
  (profile.blocks as Record<string, unknown>).deps = { type: "guard", checks: ["dependencies-unchanged", "dependencies-unchanged"] };
  assert.match(errorsOf(profile), /lists guard check 'dependencies-unchanged' twice/);
  (profile.blocks as Record<string, unknown>).deps = { type: "guard", checks: ["run(rm -rf /)"] };
  assert.match(errorsOf(profile), /unknown guard check/);
  (profile.blocks as Record<string, unknown>).deps = { type: "guard", checks: ["tests-not-removed"], prompt: "judge" };
  assert.match(errorsOf(profile), /unknown field 'prompt'/);
});

test("guards run at the stop only", () => {
  const profile = base();
  profile.editions[0]!.onTool = ["watch", "deps"];
  assert.match(errorsOf(profile), /runs at the stop moment, not tool/);
});

test("a Supervisor rule can ask the agent to check with the user", () => {
  const node = compileEdition(base(), "standard").nodes.find((item) => item.blockId === "watch")!;
  assert.deepEqual(node.rules, { "check-changed": { action: "ask" } });
  const profile = base();
  (profile.blocks as Record<string, unknown>).watch = { type: "supervisor-rules", rules: { "check-changed": "pray" } };
  assert.match(errorsOf(profile), /must be off, nudge, block, or ask/);
});

test("a prompt no block uses is rejected", () => {
  const profile = base();
  (profile.prompts as Record<string, unknown>).leftover = { text: "Nobody reads this." };
  assert.match(errorsOf(profile), /Prompt 'leftover' is not used by any block/);
});

test("an edition's budgets override the package's, field by field", () => {
  assert.deepEqual(compileEdition(base(), "strict").budgets, { perStop: { maxTokens: 9000, maxSeconds: 120 } });
  assert.deepEqual(compileEdition(base(), "standard").budgets, { perStop: { maxTokens: 9000, maxSeconds: 60 } });
  const profile = base();
  profile.editions[1]!.budgets = { perStop: { maxSeconds: 9999 } };
  assert.match(errorsOf(profile), /Edition 'strict' budgets perStop maxSeconds must be from 1 to 600/);
});

test("diffProfilePackages names changed paths the way variantOf does", () => {
  const a = base();
  const b = structuredClone(a);
  b.id = "probe-b";
  b.editions[1]!.onTool = [];
  (b.blocks as Record<string, any>).review.model = "balanced";
  delete (b.prompts as Record<string, unknown>).judge;
  assert.deepEqual(diffProfilePackages(a, b), ["blocks.review.model", "editions.strict.onTool", "id", "prompts.judge"]);
});

test("checkVariantOf compares the declared changes with the real ones", () => {
  const a = base();
  const b = structuredClone(a);
  b.id = "probe-b";
  b.displayName = "Probe B";
  (b.blocks as Record<string, any>).review.model = "balanced";
  b.variantOf = { id: "probe", version: "1.0", changed: ["blocks.review"] };
  assert.deepEqual(checkVariantOf(b, a), { ok: true, undeclared: [], unchanged: [] });
  b.variantOf = { id: "probe", version: "1.0", changed: ["blocks.checks"] };
  assert.deepEqual(checkVariantOf(b, a), { ok: false, undeclared: ["blocks.review.model"], unchanged: ["blocks.checks"] });
  b.variantOf = { id: "other", version: "1.0", changed: ["blocks.review"] };
  assert.match(checkVariantOf(b, a).wrongBase!, /names other@1\.0, not probe@1\.0/);
});

test("DeepSeek's B variants declare exactly what changed from their A", () => {
  const pairs: Array<[string, string]> = [
    ["bugfix-proof-first-solo-plan-1.0", "bugfix-proof-first-1.0"],
    ["feature-acceptance-first-unknown-blocks-1.0", "feature-acceptance-first-1.0"],
    ["refactor-behaviour-locked-churn-block-1.0", "refactor-behaviour-locked-1.0"],
    ["tests-behaviour-pins-required-checks-1.0", "tests-behaviour-pins-1.0"],
    ["security-threat-first-escalation-1.0", "security-threat-first-1.0"],
  ];
  for (const [variant, baseline] of pairs) {
    const result = checkVariantOf(candidate(variant), candidate(baseline));
    assert.equal(result.ok, true, `${variant}: ${JSON.stringify(result)}`);
  }
});

test("all candidates and fixtures still validate", () => {
  for (const name of readdirSync(CANDIDATES).filter((file) => file.endsWith(".json"))) {
    assert.equal(errorsOf(JSON.parse(readFileSync(join(CANDIDATES, name), "utf8"))), "", name);
  }
  for (const name of ["bug-hunter-1.0", "safe-refactor-1.0"]) assert.equal(errorsOf(load(name)), "", name);
});
