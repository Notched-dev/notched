import assert from "node:assert/strict";
import { test } from "node:test";
import { setupForEditionV2, setupForIntensity } from "@notched/adapter-claude-code";
import { listLibrary } from "@notched/profiles";

const always = { hasSettings: () => true };

test("General 1.1: Light has no checker or steering; Standard checks with Jev and steers softly; Strict steers on a strong model that may stop, and screens claims", async () => {
  const { entries } = await listLibrary();
  const general = entries.find((entry) => entry.profileId === "general" && entry.version === "1.1")!;
  assert.ok(general, "General 1.1 is in the library");
  const light = setupForIntensity(general, "light", ".", "test", always);
  assert.equal(light.quickCheck, undefined);
  assert.equal(light.steering, undefined);
  const standard = setupForIntensity(general, "standard", ".", "test", always);
  assert.deepEqual(standard.quickCheck, { step: "manage-run.check", jev: true, model: { kind: "fast" }, probes: ["task-drift", "outside-task"], screenClaims: false });
  assert.deepEqual(standard.steering, { step: "manage-run.steer", model: { kind: "balanced" }, escalateOn: ["task-drift", "outside-task", "watch"], preventive: true, canStop: false, maxLooks: 3 });
  const strict = setupForIntensity(general, "strict", ".", "test", always);
  assert.equal(strict.quickCheck?.screenClaims, true);
  assert.deepEqual(strict.steering?.model, { kind: "strong", prefer: "anthropic/claude-sonnet-5.5" });
  assert.equal(strict.steering?.canStop, true);
  assert.ok(strict.notes?.some((note) => /strong model \(preferably anthropic\/claude-sonnet-5\.5\)/.test(note)));
});

test("every built-in v2 Profile's new version runs its own checker and steering, with its own steering prompt", async () => {
  const { v2Entries } = await listLibrary();
  const current = v2Entries.filter((entry) => entry.source === "built-in" && !entry.retired);
  assert.equal(current.length, 5);
  for (const entry of current) {
    for (const edition of entry.package.editions) {
      const setup = setupForEditionV2(entry, edition.id, ".", "test", always);
      assert.ok(setup.quickCheck, `${entry.profileId} ${edition.id} has a checker`);
      assert.equal(setup.steering?.prompt, "steer-method", `${entry.profileId} ${edition.id} steers with its own method`);
      assert.equal(setup.steering?.canStop, edition.id === "strict");
      assert.equal(setup.quickCheck?.screenClaims, edition.id === "strict");
    }
  }
});

test("v1 checker and steering settings are checked: unknown values fail the setup with a plain reason", async () => {
  const { entries } = await listLibrary();
  const general = structuredClone(entries.find((entry) => entry.profileId === "general" && entry.version === "1.1")!);
  const step = general.package.intensityVariants.find((item) => item.id === "standard")!.steps.find((item) => item.id === "manage-run")!;
  step.settings = { ...step.settings, steer: "huge" };
  assert.throws(() => setupForIntensity(general, "standard", ".", "test", always), /steer setting 'huge'/);
  step.settings = { checker: "jev", probes: "task-drift,vibes" };
  assert.throws(() => setupForIntensity(general, "standard", ".", "test", always), /unknown probe 'vibes'/);
});
