import assert from "node:assert/strict";
import { test } from "node:test";
import { compileEdition, compileProfileEdition, parseCondition, parseGuardCheck, validateProfilePackageV2, type ProfilePackageV2 } from "../src/index.js";

const SHA = `sha256:${"a".repeat(64)}`;

/** A small open package to vary in each test. */
function base(): ProfilePackageV2 {
  return {
    schemaVersion: "notched.profile/2",
    id: "probe",
    version: "1.0",
    displayName: "Probe",
    prompts: { judge: { text: "Judge the diff." }, member: { text: "Review the plan." } },
    blocks: {
      plan: { type: "council", members: [{ persona: "skeptic", prompt: "member", model: { kind: "balanced", prefer: "vendor/model-x" } }] },
      checks: { type: "checks" },
      review: { type: "evaluator", prompt: "judge", model: { kind: "strong" }, settings: { blocks: "never" } },
      gate: { type: "gate" },
    },
    editions: [
      { id: "standard", label: "Standard", onPrompt: ["plan"], onTool: [], onStop: ["checks", "review", "gate"] },
      {
        id: "strict",
        label: "Strict",
        onPrompt: ["plan"],
        onTool: [],
        onStop: ["checks", { block: "review", when: "  checks.failed  ", settings: { blocks: "fail" } }, "gate"],
      },
    ],
    defaultEditionId: "standard",
  } as unknown as ProfilePackageV2;
}

const blocksOf = (profile: ProfilePackageV2) => profile.blocks as Record<string, any>;

test("the probe package is valid, so the compile tests below exercise accepted input", () => {
  assert.deepEqual(validateProfilePackageV2(base()).errors, []);
});

test("an unknown edition id throws and names the Profile and edition", () => {
  assert.throws(() => compileEdition(base(), "Standard"), /Profile 'probe@1\.0' has no edition 'Standard'/);
  assert.throws(() => compileEdition(base(), ""), /has no edition ''/);
});

test("the same block twice in one moment (which the validator rejects) still gets distinct node ids, chained in order", () => {
  const profile = base();
  (profile.editions[1]!.onStop as unknown[]).splice(2, 0, "review");
  assert.match(validateProfilePackageV2(profile).errors.join(" "), /lists block 'review' twice/);
  const graph = compileEdition(profile, "strict");
  const stop = graph.nodes.filter((node) => node.moment === "stop").map((node) => node.id);
  assert.deepEqual(stop, ["stop.0.checks", "stop.1.review", "stop.2.review", "stop.3.gate"]);
  assert.equal(new Set(graph.nodes.map((node) => node.id)).size, graph.nodes.length);
  assert.deepEqual(graph.edges, [
    { from: "stop.0.checks", to: "stop.1.review" },
    { from: "stop.1.review", to: "stop.2.review" },
    { from: "stop.2.review", to: "stop.3.gate" },
  ]);
  assert.deepEqual(graph.entry, { prompt: "prompt.0.plan", stop: "stop.0.checks" });
});

test("a moment with no steps has no entry, and edges never cross moments", () => {
  const graph = compileEdition(base(), "standard");
  assert.deepEqual(graph.entry, { prompt: "prompt.0.plan", stop: "stop.0.checks" });
  assert.equal("tool" in graph.entry, false);
  const momentOf = new Map(graph.nodes.map((node) => [node.id, node.moment]));
  for (const edge of graph.edges) assert.equal(momentOf.get(edge.from), momentOf.get(edge.to));
});

test("a condition is trimmed and per-edition settings apply to that edition only", () => {
  const conditional = compileEdition(base(), "strict").nodes.find((node) => node.blockId === "review")!;
  const plain = compileEdition(base(), "standard").nodes.find((node) => node.blockId === "review")!;
  assert.deepEqual(conditional.when, { kind: "checks.failed" });
  assert.deepEqual(conditional.settings, { blocks: "fail" });
  assert.equal("when" in plain, false);
  assert.deepEqual(plain.settings, { blocks: "never" });
});

test("per-edition settings are copies: changing a compiled node never changes the package or a later compile", () => {
  const profile = base();
  const first = compileEdition(profile, "strict");
  first.nodes.find((node) => node.blockId === "review")!.settings.blocks = "unknown";
  first.nodes.find((node) => node.blockId === "plan")!.members![0]!.model.kind = "fast";
  assert.equal(blocksOf(profile).review.settings.blocks, "never");
  assert.deepEqual(blocksOf(profile).plan.members[0].model, { kind: "balanced", prefer: "vendor/model-x" });
  assert.deepEqual(compileEdition(profile, "strict"), compileEdition(base(), "strict"));
});

test("model choices keep prefer only when given, and sealed prompts are resolved as copies", () => {
  const profile = base();
  (profile.prompts as Record<string, unknown>).judge = { sealed: { ref: "official/judge@1", sha256: SHA } };
  const graph = compileEdition(profile, "standard");
  const review = graph.nodes.find((node) => node.blockId === "review")!;
  assert.deepEqual(review.model, { kind: "strong" });
  assert.equal("prefer" in review.model!, false);
  assert.deepEqual(review.prompt, { id: "judge", sealed: { ref: "official/judge@1", sha256: SHA } });
  assert.deepEqual(graph.nodes.find((node) => node.blockId === "plan")!.members, [
    { persona: "skeptic", prompt: { id: "member", text: "Review the plan." }, model: { kind: "balanced", prefer: "vendor/model-x" } },
  ]);
  (review.prompt as { sealed: { sha256: string } }).sealed.sha256 = "changed";
  assert.equal((profile.prompts as Record<string, any>).judge.sealed.sha256, SHA);
});

test("references the validator would reject throw instead of compiling silently", () => {
  const undefinedBlock = base();
  (undefinedBlock.editions[0]!.onStop as unknown[]).splice(0, 1, "missing");
  assert.throws(() => compileEdition(undefinedBlock, "standard"), /names undefined block 'missing'/);

  const wrongMoment = base();
  (wrongMoment.editions[0]!.onTool as unknown[]).push("checks");
  assert.throws(() => compileEdition(wrongMoment, "standard"), /Block 'checks' cannot run at the tool moment/);

  const badCondition = base();
  (badCondition.editions[0]!.onStop as unknown[])[1] = { block: "review", when: "checks.passed || checks.failed" };
  assert.throws(() => compileEdition(badCondition, "standard"), /Unknown condition 'checks\.passed \|\| checks\.failed'/);

  const notAReference = base();
  (notAReference.editions[0]!.onStop as unknown[])[1] = { block: "review" };
  assert.throws(() => compileEdition(notAReference, "standard"), /onStop\[1\] is not a block reference/);

  const missingPrompt = base();
  delete (missingPrompt.prompts as Record<string, unknown>).judge;
  assert.throws(() => compileEdition(missingPrompt, "standard"), /Undefined prompt 'judge'/);
});

test("budgets: absent everywhere means no budgets key; an edition's perPrompt merges beside the package's perStop", () => {
  assert.equal("budgets" in compileEdition(base(), "standard"), false);
  const profile = base();
  profile.budgets = { perStop: { maxSeconds: 60 } } as NonNullable<ProfilePackageV2["budgets"]>;
  profile.editions[1]!.budgets = { perPrompt: { maxTokens: 500 } } as NonNullable<ProfilePackageV2["budgets"]>;
  assert.deepEqual(compileEdition(profile, "strict").budgets, { perPrompt: { maxTokens: 500 }, perStop: { maxSeconds: 60 } });
  assert.deepEqual(compileEdition(profile, "standard").budgets, { perStop: { maxSeconds: 60 } });
  const editionOnly = base();
  editionOnly.editions[0]!.budgets = { perStop: { maxTokens: 100 } } as NonNullable<ProfilePackageV2["budgets"]>;
  assert.deepEqual(compileEdition(editionOnly, "standard").budgets, { perStop: { maxTokens: 100 } });
});

test("compileProfileEdition dispatches a v2 package to compileEdition", () => {
  assert.deepEqual(compileProfileEdition(base(), "strict"), compileEdition(base(), "strict"));
});

test("attempt conditions accept exactly 1 through 20, with any spacing around '<'", () => {
  assert.deepEqual(parseCondition("attempt<1"), { kind: "attempt-below", limit: 1 });
  assert.deepEqual(parseCondition(" attempt   <   20 "), { kind: "attempt-below", limit: 20 });
  assert.deepEqual(parseCondition("attempt < 007"), { kind: "attempt-below", limit: 7 });
  for (const text of ["attempt < 21", "attempt < 0", "attempt < -1", "attempt < 1.5", "attempt <= 3", "attempt > 3", "Attempt < 3", "attempt < 99999999999999999999"]) {
    assert.equal(parseCondition(text), undefined, text);
  }
});

test("conditions are case sensitive and never partially matched", () => {
  for (const text of ["", "   ", "Checks.passed", "checks.passed.", "checks.passed extra", "triage.changerequested", "supervisor.flagged()", "supervisor.flagged(Test-Disabled)"]) {
    assert.equal(parseCondition(text), undefined, JSON.stringify(text));
  }
  assert.deepEqual(parseCondition("\ttriage.changeRequested\n"), { kind: "triage.changeRequested" });
});

test("file globs in conditions and guards: 1 to 200 characters, no whitespace, no parentheses, no '..'", () => {
  const glob200 = "a".repeat(200);
  assert.deepEqual(parseCondition(`files.changed(${glob200})`), { kind: "files.changed", glob: glob200 });
  assert.equal(parseCondition(`files.changed(${glob200}a)`), undefined);
  assert.deepEqual(parseGuardCheck(`files-unchanged(${glob200})`), { kind: "files-unchanged", glob: glob200 });
  assert.equal(parseGuardCheck(`files-unchanged(${glob200}a)`), undefined);
  for (const glob of ["", "a b", "a(b)", "src/..", "..", "src/...ts", "a\tb"]) {
    assert.equal(parseCondition(`files.changed(${glob})`), undefined, glob);
    assert.equal(parseGuardCheck(`no-new-files(${glob})`), undefined, glob);
  }
  assert.deepEqual(parseGuardCheck("  tests-not-removed  "), { kind: "tests-not-removed" });
  assert.equal(parseGuardCheck("tests-not-removed()"), undefined);
  assert.equal(parseGuardCheck("dependencies-unchanged(package.json)"), undefined);
});
