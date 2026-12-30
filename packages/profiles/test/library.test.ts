import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listLibrary, projectProfileFileText, readProjectProfile, validateProjectProfileSelection, PROJECT_PROFILE_FILE } from "../src/library.js";

const temp = () => mkdtempSync(join(tmpdir(), "notched-library-"));

test("the built-in library offers Notched Core as three fixed, named editions", async () => {
  const empty = temp();
  try {
    const { entries, invalid } = await listLibrary({ libraryDir: empty });
    assert.deepEqual(invalid, []);
    const core = entries.find((entry) => entry.profileId === "core");
    assert.equal(core?.source, "built-in");
    assert.equal(core?.publisherId, "notched");
    assert.equal(core?.sector, "general");
    assert.deepEqual(core?.executionModes, ["local"]);
    assert.equal(core?.defaultIntensityId, "standard");
    assert.deepEqual(core?.intensities.map((intensity) => intensity.editionId), ["notched/core-general-light", "notched/core-general-standard", "notched/core-general-strict"]);
    assert.equal(core?.intensities[1]!.editionName, "Notched Core · General · Notch 2");
    assert.deepEqual(core?.intensities[1]!.steps.map((step) => step.role), ["council", "builder", "supervisor", "gate"]);
    assert.ok(core?.intensities.every((intensity) => intensity.steps.every((step) => step.summary)));
    const council = (id: string) => core?.intensities.find((intensity) => intensity.id === id)?.steps.find((step) => step.role === "council");
    assert.equal(council("light"), undefined);
    assert.deepEqual(council("standard")?.settings, { requirements: "advisory" });
    assert.deepEqual(council("strict")?.settings, { requirements: "required" });
    const strict = core?.intensities.find((intensity) => intensity.id === "strict");
    assert.deepEqual(strict?.steps.map((step) => step.id), ["plan-requirements", "build", "manage-run", "final-review", "verify-project-checks"]);
    assert.deepEqual(strict?.steps.find((step) => step.id === "final-review")?.settings, { review: "final", block: "unverified" });
    assert.match(core!.packageHash, /^sha256:[0-9a-f]{64}$/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("an installed package without publisher, sector, or modes gets plain defaults in its edition IDs", async () => {
  const dir = temp();
  try {
    const builtIn = JSON.parse(readFileSync(new URL("../library/retired/core-1.0.json", import.meta.url), "utf8"));
    writeFileSync(join(dir, "mine.json"), JSON.stringify({ ...builtIn, id: "careful", displayName: "Careful", metadata: undefined }));
    const { entries } = await listLibrary({ libraryDir: dir });
    const mine = entries.find((entry) => entry.profileId === "careful");
    assert.equal(mine?.intensities[0]!.editionId, "unpublished/careful-general-light");
    assert.deepEqual(mine?.executionModes, ["local"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("installed packages are listed; invalid ones and changed copies of a published version are reported, never offered", async () => {
  const dir = temp();
  try {
    const builtIn = JSON.parse(readFileSync(new URL("../library/retired/core-1.0.json", import.meta.url), "utf8"));
    writeFileSync(join(dir, "mine.json"), JSON.stringify({ ...builtIn, id: "my-careful", displayName: "My careful flow", metadata: { publisherId: "me" } }));
    writeFileSync(join(dir, "broken.json"), "{ not json");
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ ...builtIn, id: "Bad ID" }));
    writeFileSync(join(dir, "tampered.json"), JSON.stringify({ ...builtIn, displayName: "Notched Core (edited)" }));
    const { entries, invalid } = await listLibrary({ libraryDir: dir });
    const mine = entries.find((entry) => entry.profileId === "my-careful");
    assert.equal(mine?.source, "installed");
    assert.equal(mine?.publisherId, "me");
    // The built-in version stays; the tampered installed copy of it is not offered.
    const cores = entries.filter((entry) => entry.profileId === "core");
    assert.deepEqual(cores.map((entry) => `${entry.version}:${entry.source}`), ["1.0:built-in", "1.1:built-in"]);
    const problems = invalid.map((item) => `${item.path} ${item.errors.join(" ")}`).join("\n");
    assert.match(problems, /broken\.json Not a readable Profile package/);
    assert.match(problems, /bad\.json .*stable lowercase/);
    assert.match(problems, /core@1\.0 is already provided by the built-in library with different contents/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the project's Profile choice is read strictly and checked against the library", async () => {
  const project = temp();
  try {
    assert.deepEqual(await readProjectProfile(project), { state: "none" });
    const selection = { profileId: "core", version: "1.0", intensityId: "light" };
    writeFileSync(join(project, PROJECT_PROFILE_FILE), projectProfileFileText(selection));
    assert.deepEqual(await readProjectProfile(project), { state: "ok", selection });
    writeFileSync(join(project, PROJECT_PROFILE_FILE), JSON.stringify({ schemaVersion: "notched.project-profile/1", ...selection, extra: 1 }));
    const invalid = await readProjectProfile(project);
    assert.equal(invalid.state, "invalid");
    const { entries } = await listLibrary({ libraryDir: project });
    assert.deepEqual(validateProjectProfileSelection(selection, entries), []);
    assert.match(validateProjectProfileSelection({ ...selection, intensityId: "turbo" }, entries)[0]!, /no intensity 'turbo'/);
    assert.match(validateProjectProfileSelection({ ...selection, version: "9.9" }, entries)[0]!, /not in the library/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("library entries carry summary, use cases, and tags; installed Profiles follow NOTCHED_HOME", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { listLibrary } = await import("../src/library.js");
  const home = mkdtempSync(join(tmpdir(), "notched-library-home-"));
  const previous = process.env.NOTCHED_HOME;
  try {
    mkdirSync(join(home, "library"));
    writeFileSync(join(home, "library", "fixer.json"), JSON.stringify({
      schemaVersion: "notched.profile/1", id: "fixer", version: "1.0", displayName: "Fixer", defaultIntensityId: "light",
      metadata: { publisherId: "example", summary: "Example: fixes bugs.", useCases: ["bug-fixing"], tags: ["tests"], sector: "web" },
      intensityVariants: [{ id: "light", label: "Light", steps: [{ id: "build", role: "builder", instruction: "Work.", mandatory: true, requiredCapabilities: [] }] }],
    }));
    process.env.NOTCHED_HOME = home;
    const listing = await listLibrary();
    const fixer = listing.entries.find((entry) => entry.profileId === "fixer");
    assert.ok(fixer, JSON.stringify(listing.invalid));
    assert.equal(fixer.source, "installed");
    assert.equal(fixer.summary, "Example: fixes bugs.");
    assert.deepEqual(fixer.useCases, ["bug-fixing"]);
    assert.deepEqual(fixer.tags, ["tests"]);
    const core = listing.entries.find((entry) => entry.profileId === "core");
    assert.ok(core?.summary, "the built-in starting point has a summary");
    assert.deepEqual(core?.useCases, ["general"]);
  } finally {
    if (previous === undefined) delete process.env.NOTCHED_HOME;
    else process.env.NOTCHED_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test("General is the built-in general Profile; Notched Core is retired but still resolves", async () => {
  const empty = temp();
  try {
    const { all, invalid } = await listLibrary({ libraryDir: empty });
    assert.deepEqual(invalid, []);
    const general = all.find((entry) => entry.profileId === "general");
    assert.equal(general?.displayName, "General");
    assert.equal(general?.retired, undefined, "General is offered");
    // Named after its sector, it says "General" once.
    assert.deepEqual(general?.intensities.map((intensity) => intensity.editionId), ["notched/general-light", "notched/general-standard", "notched/general-strict"]);
    assert.equal(general?.intensities.find((intensity) => intensity.id === "standard")?.editionName, "General · Notch 2");
    // Retired versions keep their IDs, so old choices and receipts still find them.
    const core = all.filter((entry) => entry.profileId === "core");
    assert.deepEqual(core.map((entry) => entry.version).sort(), ["1.0", "1.1"]);
    assert.ok(core.every((entry) => entry.retired === true && entry.source === "built-in"));
    assert.equal(core[0]?.intensities.find((intensity) => intensity.id === "standard")?.editionId, "notched/core-general-standard");
    assert.equal(core[0]?.intensities.find((intensity) => intensity.id === "standard")?.editionName, "Notched Core · General · Notch 2");
    // A starter still names its sector.
    assert.equal(all.find((entry) => entry.profileId === "bugfix-proof-first")?.intensities[0]?.editionId, "notched/bugfix-proof-first-general-standard");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("people see Notched's levels as Notch 1, 2 and 3; ids, edition ids and package labels stay as published", async () => {
  const { levelName } = await import("../src/library.js");
  const empty = temp();
  try {
    const { entries } = await listLibrary({ libraryDir: empty });
    const general = entries.find((entry) => entry.profileId === "general");
    assert.deepEqual(general?.intensities.map((intensity) => intensity.label), ["Notch 1", "Notch 2", "Notch 3"]);
    assert.deepEqual(general?.intensities.map((intensity) => intensity.id), ["light", "standard", "strict"]);
    assert.ok(general?.intensities[2]!.editionId.endsWith("-strict"), "edition ids are unchanged");
    assert.equal(general?.intensities[2]!.editionName, "General · Notch 3");
    const pkg = general?.package as { editions?: Array<{ label: string }>; intensityVariants?: Array<{ label: string }> };
    assert.deepEqual((pkg.editions ?? pkg.intensityVariants)!.map((item) => item.label), ["Light", "Standard", "Strict"], "the package itself is not rewritten");
    assert.equal(levelName("thorough", "Thorough"), "Thorough", "another publisher's own level keeps its label");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
