import assert from "node:assert/strict";
import test from "node:test";
import type { LibraryEntry } from "@notched/profiles";
import { findEdition } from "../src/findEdition.js";

const entry = (version: string) => ({ profileId: "p", version, intensities: [{ id: "standard", label: "Standard", editionId: "candidate/p-general-standard", editionName: "P · Standard", steps: [] }] }) as unknown as LibraryEntry;

test("without a version the newest is chosen and the others are named; with @version that one is", () => {
  const entries = [entry("1.0"), entry("1.10"), entry("1.2")];
  const newest = findEdition(entries, "candidate/p-general-standard")!;
  assert.equal(newest.entry.version, "1.10", "1.10 is newer than 1.2");
  assert.deepEqual(newest.otherVersions, ["1.2", "1.0"]);
  assert.equal(findEdition(entries, "candidate/p-general-standard@1.0")!.entry.version, "1.0");
  assert.equal(findEdition(entries, "candidate/p-general-standard@2.0"), undefined);
  assert.equal(findEdition(entries, "candidate/other"), undefined);
});

test("--edition keeps the project's Profile; without that edition it is General, and the note says so", async () => {
  const { listLibrary } = await import("@notched/profiles");
  const { editionInCurrentProfile } = await import("../src/findEdition.js");
  const { all } = await listLibrary({ libraryDir: "__no_installed_profiles__" });
  assert.deepEqual(editionInCurrentProfile(all, { profileId: "bugfix-proof-first", version: "1.1" }, "strict"), { arg: "notched/bugfix-proof-first-general-strict@1.1" });
  assert.deepEqual(editionInCurrentProfile(all, { profileId: "tests-behaviour-pins", version: "1.1" }, "quick"), { arg: "notched/tests-behaviour-pins-general-quick@1.1" }, "a Profile's own edition names work too");
  // A retired Profile the project still follows keeps it: switching strictness is not switching Profile.
  assert.deepEqual(editionInCurrentProfile(all, { profileId: "core", version: "1.0" }, "strict"), { arg: "notched/core-general-strict@1.0" });
  const noLight = editionInCurrentProfile(all, { profileId: "bugfix-proof-first", version: "1.1" }, "light")!;
  assert.equal(noLight.arg, "notched/general-light@1.0");
  assert.match(noLight.note ?? "", /Bugfix: Proof First 1\.1 has no light edition \(it has Standard, Strict\), so this switches the project to General/);
  assert.deepEqual(editionInCurrentProfile(all, undefined, "standard"), { arg: "notched/general-standard@1.0" }, "no choice yet: General");
  assert.match(editionInCurrentProfile(all, { profileId: "gone", version: "1.0" }, "strict")!.note ?? "", /is not in the library/);
  assert.equal(editionInCurrentProfile(all, { profileId: "bugfix-proof-first", version: "1.1" }, "quick"), undefined, "neither has it");
});
