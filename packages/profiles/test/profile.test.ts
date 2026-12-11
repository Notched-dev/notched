import assert from "node:assert/strict";
import { test } from "node:test";
import { validateProfilePackage, type ProfilePackage } from "@notched/profiles";

function profile(): Record<string, any> {
  return {
    schemaVersion: "notched.profile/1",
    id: "local-review",
    version: "1.0",
    displayName: "Local Review",
    defaultIntensityId: "balanced",
    intensityVariants: [
      {
        id: "balanced",
        label: "Balanced",
        steps: [
          { id: "council", role: "council", instruction: "Write requirements.", mandatory: true, requiredCapabilities: ["workspace.read"] },
        ],
      },
    ],
  };
}
const validate = (value: unknown) => validateProfilePackage(value as ProfilePackage);

test("a well-formed Profile is valid and hashed", () => {
  const result = validate(profile());
  assert.equal(result.valid, true, result.errors.join(" "));
  assert.match(result.packageHash!, /^sha256:[0-9a-f]{64}$/);
});

test("non-string ids are rejected even when they coerce to a valid id", () => {
  for (const mutate of [
    (p: any) => { p.id = ["local-review"]; },
    (p: any) => { p.id = null; },
    (p: any) => { p.version = ["1.0"]; },
    (p: any) => { p.intensityVariants[0].id = ["balanced"]; },
    (p: any) => { p.intensityVariants[0].steps[0].id = null; },
    (p: any) => { p.defaultIntensityId = ["balanced"]; },
  ]) {
    const p = profile();
    mutate(p);
    assert.equal(validate(p).valid, false);
  }
});

test("invalid roles are rejected", () => {
  for (const role of ["reviewer", "", null, ["council"]]) {
    const p = profile();
    p.intensityVariants[0].steps[0].role = role;
    assert.equal(validate(p).valid, false, `role ${JSON.stringify(role)}`);
  }
});

test("missing or non-boolean mandatory is rejected", () => {
  for (const mandatory of [undefined, "true", "false", 0, 1, null]) {
    const p = profile();
    if (mandatory === undefined) delete p.intensityVariants[0].steps[0].mandatory;
    else p.intensityVariants[0].steps[0].mandatory = mandatory;
    assert.equal(validate(p).valid, false, `mandatory ${JSON.stringify(mandatory)}`);
  }
});

test("metadata must hold known string fields", () => {
  const p = profile();
  p.metadata = { publisherId: 42 };
  assert.equal(validate(p).valid, false);
  p.metadata = { publisherId: "acme", signedBy: "acme" };
  assert.equal(validate(p).valid, false);
  p.metadata = { publisherId: "acme", description: "Example" };
  assert.equal(validate(p).valid, true);
});

test("step settings are flat, with stable keys and simple values", () => {
  const withSettings = (settings: unknown) => {
    const p = profile();
    p.intensityVariants[0].steps[0].settings = settings;
    return validate(p);
  };
  assert.equal(withSettings({ requirements: "advisory", rounds: 2, strict: true }).valid, true);
  for (const bad of [[], "advisory", null, { Requirements: "x" }, { requirements: "" }, { requirements: { nested: true } }, { rounds: Number.NaN }, { note: "x".repeat(201) }]) {
    assert.equal(withSettings(bad).valid, false, `settings ${JSON.stringify(bad)}`);
  }
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`k${index}`, index]));
  assert.equal(withSettings(many).valid, false);
});

test("metadata may name a sector and where the Profile may run", () => {
  const withMeta = (metadata: unknown) => {
    const p = profile();
    p.metadata = metadata;
    return validate(p);
  };
  assert.equal(withMeta({ sector: "web", executionModes: ["hosted"] }).valid, true);
  const dropped = withMeta({ executionModes: ["official-byok", "hosted"] });
  assert.equal(dropped.valid, false, "Official BYOK was dropped on 2026-12-05");
  assert.match(dropped.errors.join(" "), /dropped on 2026-12-05/);
  for (const bad of [{ sector: "Web" }, { sector: 3 }, { executionModes: [] }, { executionModes: ["cloud"] }, { executionModes: ["local", "local"] }, { executionModes: "local" }]) {
    assert.equal(withMeta(bad).valid, false, JSON.stringify(bad));
  }
});

test("library metadata: a one-line summary, use cases, and tags, all bounded", () => {
  const withMeta = (metadata: unknown) => {
    const p = profile();
    p.metadata = metadata;
    return validate(p);
  };
  assert.equal(withMeta({ summary: "Fixes bugs with a failing test first.", useCases: ["bug-fixing", "tests"], tags: ["typescript"] }).valid, true);
  assert.equal(withMeta({ useCases: [], tags: [] }).valid, true, "empty lists are allowed");
  for (const bad of [
    { summary: "" },
    { summary: "two\nlines" },
    { summary: "x".repeat(161) },
    { summary: 3 },
    { useCases: ["Bug-Fixing"] },
    { useCases: ["tests", "tests"] },
    { useCases: Array.from({ length: 9 }, (_, i) => `case-${i}`) },
    { tags: "typescript" },
    { tags: ["a".repeat(33)] },
    { tags: Array.from({ length: 13 }, (_, i) => `tag-${i}`) },
  ]) {
    assert.equal(withMeta(bad).valid, false, JSON.stringify(bad));
  }
});
