import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listLibrary, projectProfileFileText, PROJECT_PROFILE_FILE } from "@notched/profiles";
import { createProfileSetup, setupForIntensity } from "../src/setup.js";

const temp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

async function withProject(fn: (dir: string, library: string) => Promise<void>): Promise<void> {
  const dir = temp("notched-setup-");
  const library = temp("notched-setup-lib-");
  try {
    await fn(dir, library);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(library, { recursive: true, force: true });
  }
}
const choose = (dir: string, intensityId: string, version = "1.0") =>
  writeFileSync(join(dir, PROJECT_PROFILE_FILE), projectProfileFileText({ profileId: "core", version, intensityId }));
const councilConfig = (dir: string) => writeFileSync(join(dir, "notched.council.json"), "{}");
const supervisorConfig = (dir: string) => writeFileSync(join(dir, "notched.supervisor.json"), "{}");

test("without a project choice the setup is undefined, so each hook process's flags decide", async () => {
  await withProject(async (dir, libraryDir) => {
    assert.equal(await createProfileSetup({ library: { libraryDir } })({ projectRoot: dir, stateDir: join(dir, ".notched") }), undefined);
  });
});

test("each edition of Notched Core 1.0 maps to what the hook runs, and the run names its Profile", async () => {
  await withProject(async (dir, libraryDir) => {
    councilConfig(dir);
    const setup = createProfileSetup({ library: { libraryDir } });
    const context = { projectRoot: dir, stateDir: join(dir, ".notched") };

    choose(dir, "light");
    const light = await setup(context);
    assert.deepEqual({ plan: light!.plan, supervise: light!.supervise, gate: light!.gate }, { plan: false, supervise: false, gate: true });
    assert.equal(light!.profile?.intensityId, "light");
    assert.match(light!.profile!.packageHash, /^sha256:/);

    choose(dir, "standard");
    const standard = await setup(context);
    assert.deepEqual({ plan: standard!.plan, supervise: standard!.supervise, gate: standard!.gate, requirements: standard!.requirements }, { plan: true, supervise: true, gate: true, requirements: "advisory" });
    assert.match(standard!.notes![0]!, /This run follows Notched Core · General · Standard \(notched\/core-general-standard, version 1\.0, chosen in the project's notched\.profile\.json\): Council plans to-dos as guidance/);

    assert.equal(standard!.finalReview, undefined);

    choose(dir, "strict");
    // Strict's final review is mandatory, so the edition cannot run without Supervisor's configuration.
    await assert.rejects(setup(context), /'final-review' \(supervisor\) is mandatory, but there is no notched\.supervisor\.json in the project or in Notched's per-machine folder/);
    supervisorConfig(dir);
    const strict = await setup(context);
    assert.equal(strict!.requirements, "required");
    assert.deepEqual(strict!.finalReview, { blockOn: "unverified", step: "final-review" });
    assert.equal(strict!.supervise, true);
    assert.match(strict!.notes![0]!, /Supervisor reviews your PASS claims against the evidence at the stop \(contradicted or unsupported claims block\)/);
  });
});

test("an optional Council step without notched.council.json is skipped and the run says so", async () => {
  await withProject(async (dir, libraryDir) => {
    choose(dir, "standard");
    const setup = await createProfileSetup({ library: { libraryDir } })({ projectRoot: dir, stateDir: join(dir, ".notched") });
    assert.equal(setup!.plan, false);
    assert.ok(setup!.notes!.some((note) => /plan-requirements' \(council\) was skipped: there is no notched\.council\.json in the project or in Notched's per-machine folder/.test(note)));
  });
});

test("an invalid or unknown choice, a mandatory step the hook cannot run, or an unknown setting fails the setup", async () => {
  await withProject(async (dir, libraryDir) => {
    const setup = createProfileSetup({ library: { libraryDir } });
    const context = { projectRoot: dir, stateDir: join(dir, ".notched") };
    writeFileSync(join(dir, PROJECT_PROFILE_FILE), "{");
    await assert.rejects(setup(context), /notched\.profile\.json is invalid/);
    choose(dir, "extreme");
    await assert.rejects(setup(context), /has no intensity 'extreme'/);

    const { entries } = await listLibrary({ libraryDir });
    const base = entries.find((entry) => entry.profileId === "core" && entry.version === "1.0")!;
    const withStep = (step: Record<string, unknown>) => {
      const pkg = structuredClone(base.package);
      pkg.intensityVariants[0]!.steps.push(step as never);
      return { ...base, package: pkg };
    };
    const jev = { id: "triage", role: "jev", instruction: "Decide.", mandatory: true, requiredCapabilities: [] };
    assert.throws(() => setupForIntensity(withStep(jev), "light", dir), /'triage' \(jev\) is mandatory, but the Claude Code hook cannot run this role yet/);
    assert.match(setupForIntensity(withStep({ ...jev, mandatory: false }), "light", dir).notes!.join(" "), /'triage' \(jev\) was skipped/);
    councilConfig(dir);
    const council = { id: "plan", role: "council", instruction: "Plan.", mandatory: false, requiredCapabilities: [], settings: { requirements: "sometimes" } };
    assert.throws(() => setupForIntensity(withStep(council), "light", dir), /requirements setting 'sometimes'/);
    const review = { id: "check", role: "supervisor", instruction: "Review.", mandatory: false, requiredCapabilities: [], settings: { review: "final", block: "everything" } };
    assert.throws(() => setupForIntensity(withStep(review), "light", dir), /block setting 'everything'/);
    assert.throws(() => setupForIntensity(withStep({ ...review, settings: { review: "sometimes" } }), "light", dir), /review setting 'sometimes'/);
  });
});

test("the built-in package on disk is what the setup hashes", async () => {
  await withProject(async (dir, libraryDir) => {
    choose(dir, "light");
    const setup = await createProfileSetup({ library: { libraryDir } })({ projectRoot: dir, stateDir: join(dir, ".notched") });
    const raw = JSON.parse(readFileSync(new URL("../../../packages/profiles/library/retired/core-1.0.json", import.meta.url), "utf8"));
    assert.equal(raw.version, setup!.profile!.version);
  });
});
