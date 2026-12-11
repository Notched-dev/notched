import assert from "node:assert/strict";
import { test } from "node:test";
import { checkVariantOf, diffProfilePackages, type ProfilePackageV2 } from "../src/index.js";

/** A small open package to vary in each test. */
function base(): ProfilePackageV2 {
  return {
    schemaVersion: "notched.profile/2",
    id: "probe",
    version: "1.0",
    displayName: "Probe",
    prompts: { judge: { text: "Judge the diff." }, member: { text: "Review the plan." } },
    blocks: {
      plan: { type: "council", members: [{ persona: "skeptic", prompt: "member", model: "strong" }] },
      checks: { type: "checks" },
      review: { type: "evaluator", prompt: "judge", model: "strong", settings: { blocks: "never" } },
      gate: { type: "gate" },
    },
    editions: [
      { id: "standard", label: "Standard", onPrompt: ["plan"], onTool: [], onStop: ["checks", "review", "gate"] },
      { id: "strict", label: "Strict", onPrompt: ["plan"], onTool: [], onStop: ["checks", { block: "review", settings: { blocks: "fail" } }, "gate"] },
    ],
    defaultEditionId: "standard",
  } as unknown as ProfilePackageV2;
}

const blocksOf = (profile: ProfilePackageV2) => profile.blocks as Record<string, any>;

test("identical packages have no differences, and neither input is mutated", () => {
  const a = base();
  const b = base();
  const before = JSON.stringify([a, b]);
  assert.deepEqual(diffProfilePackages(a, b), []);
  assert.equal(JSON.stringify([a, b]), before);
});

test("object key order never counts as a change where objects are compared by key", () => {
  const a = base();
  const b = base();
  b.blocks = Object.fromEntries(Object.entries(b.blocks).reverse()) as ProfilePackageV2["blocks"];
  blocksOf(b).review = { settings: { blocks: "never" }, model: "strong", prompt: "judge", type: "evaluator" };
  assert.deepEqual(diffProfilePackages(a, b), []);
});

test("editions are compared by id, so reordering them is not a change but reordering their steps is", () => {
  const a = base();
  const b = base();
  b.editions.reverse();
  assert.deepEqual(diffProfilePackages(a, b), []);
  (b.editions.find((edition) => edition.id === "standard")!.onStop as unknown[]).reverse();
  assert.deepEqual(diffProfilePackages(a, b), ["editions.standard.onStop"]);
});

test("added and removed fields are reported at their own path, sorted, once each", () => {
  const a = base();
  const b = base();
  delete blocksOf(b).checks;
  blocksOf(b).extra = { type: "checks" };
  b.editions.push({ id: "fast", label: "Fast", onPrompt: [], onTool: [], onStop: ["gate"] } as unknown as ProfilePackageV2["editions"][number]);
  b.budgets = { perStop: { maxSeconds: 30 } } as NonNullable<ProfilePackageV2["budgets"]>;
  b.displayName = "Probe B";
  assert.deepEqual(diffProfilePackages(a, b), ["blocks.checks", "blocks.extra", "budgets", "displayName", "editions.fast"]);
  // Swapping the arguments reports the same paths.
  assert.deepEqual(diffProfilePackages(b, a), ["blocks.checks", "blocks.extra", "budgets", "displayName", "editions.fast"]);
});

test("a list is one value: changing one member of a council reports the list, not an index", () => {
  const a = base();
  const b = base();
  blocksOf(b).plan.members[0].model = "fast";
  assert.deepEqual(diffProfilePackages(a, b), ["blocks.plan.members"]);
});

test("a value that changes type (string to object) is reported at its own path", () => {
  const a = base();
  const b = base();
  blocksOf(b).review.model = { kind: "strong", prefer: "some/model" };
  assert.deepEqual(diffProfilePackages(a, b), ["blocks.review.model"]);
});

// Known issue: inside a list, objects are compared with JSON.stringify, so a list of the same objects written with
// a different key order is reported as changed (variant.ts, diff(): `JSON.stringify(a) !== JSON.stringify(b)`).
// The package hash uses canonical JSON and treats both packages as identical, so the bench would see a "change" that
// does not exist and checkVariantOf would demand it be declared.
test("key order inside a list's objects does not count as a change", () => {
  const a = base();
  const b = base();
  blocksOf(b).plan.members = [{ model: "strong", prompt: "member", persona: "skeptic" }];
  assert.deepEqual(diffProfilePackages(a, b), []);
});

function variant(changed: string[]): ProfilePackageV2 {
  const b = base();
  b.id = "probe-b";
  b.displayName = "Probe B";
  b.variantOf = { id: "probe", version: "1.0", changed };
  return b;
}

test("checkVariantOf: a variant that changes only bookkeeping fields and declares nothing is ok", () => {
  const b = variant([]);
  b.metadata = { summary: "Another probe.", tags: ["probe"] } as NonNullable<ProfilePackageV2["metadata"]>;
  const a = base();
  a.metadata = { summary: "A probe." } as NonNullable<ProfilePackageV2["metadata"]>;
  assert.deepEqual(checkVariantOf(b, a), { ok: true, undeclared: [], unchanged: [] });
});

test("checkVariantOf: a declared path covers changes at, below, and above it, but not a sibling sharing its prefix", () => {
  const a = base();
  const at = variant(["blocks.review.model"]);
  blocksOf(at).review.model = "fast";
  assert.equal(checkVariantOf(at, a).ok, true);

  const below = variant(["blocks.review"]);
  blocksOf(below).review.model = "fast";
  assert.equal(checkVariantOf(below, a).ok, true);

  const above = variant(["blocks.plan.members.0"]);
  blocksOf(above).plan.members[0].model = "fast";
  assert.equal(checkVariantOf(above, a).ok, true);

  // "blocks.rev" is a string prefix of "blocks.review" but not a path prefix.
  const sibling = variant(["blocks.rev"]);
  blocksOf(sibling).review.model = "fast";
  assert.deepEqual(checkVariantOf(sibling, a), { ok: false, undeclared: ["blocks.review.model"], unchanged: ["blocks.rev"] });
});

test("checkVariantOf: a declared path with nothing changed under it is reported unchanged", () => {
  const result = checkVariantOf(variant(["editions.strict.onStop"]), base());
  assert.deepEqual(result, { ok: false, undeclared: [], unchanged: ["editions.strict.onStop"] });
});

test("checkVariantOf: a missing variantOf or a different base version is a wrong base, never ok", () => {
  const a = base();
  const none = base();
  none.id = "probe-b";
  const missing = checkVariantOf(none, a);
  assert.equal(missing.ok, false);
  assert.match(missing.wrongBase!, /declares no variantOf/);

  const other = variant([]);
  other.variantOf = { id: "probe", version: "1.1", changed: [] } as NonNullable<ProfilePackageV2["variantOf"]>;
  const wrong = checkVariantOf(other, a);
  assert.equal(wrong.ok, false);
  assert.match(wrong.wrongBase!, /names probe@1\.1, not probe@1\.0/);
  // The diff is still reported so a caller can show both problems at once.
  assert.deepEqual(wrong.undeclared, []);
});

test("checkVariantOf: the variantOf field itself is bookkeeping and never needs declaring", () => {
  const a = base();
  a.variantOf = { id: "root", version: "1.0", changed: ["blocks.plan"] } as NonNullable<ProfilePackageV2["variantOf"]>;
  const b = variant([]);
  assert.equal(checkVariantOf(b, a).ok, true);
});

// Known issue: BOOKKEEPING lists "metadata.summary" and "metadata.tags", but when the base has no metadata object at
// all and the variant adds one holding only a summary, diff() reports the single path "metadata", which no
// bookkeeping entry matches (variant.ts, checkVariantOf filter). The variant is then flagged with an undeclared change.
test("adding metadata that holds only a summary to a base without metadata is bookkeeping", () => {
  const b = variant([]);
  b.metadata = { summary: "Another probe." } as NonNullable<ProfilePackageV2["metadata"]>;
  assert.deepEqual(checkVariantOf(b, base()), { ok: true, undeclared: [], unchanged: [] });
});
