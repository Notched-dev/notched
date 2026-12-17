import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compileV1Intensity, listLibrary } from "@notched/profiles";
import type { SupervisorConfig, SupervisorDependencies, SupervisorResult } from "@notched/supervisor";
import { runFinalReview } from "../src/finalReview.js";
import { setupForIntensity } from "../src/setup.js";

const CONFIG: SupervisorConfig = {
  schemaVersion: "notched.supervisor/1",
  provider: "openrouter",
  model: "vendor/default",
  kinds: { fast: "vendor/fast", strong: "vendor/strong" },
  budgets: { maxTotalTokens: 12000, maxCostUsd: 0.05, maxTimeMs: 30000, maxOutputTokens: 2000 },
  maxDiffChars: 30000,
} as SupervisorConfig;

/** Runs the final review with a fake Supervisor; returns the model it was given and the record written. */
async function review(model: { kind: "fast" | "balanced" | "strong"; prefer?: string } | undefined, keys: Record<string, string> = { OPENROUTER_API_KEY: "k" }) {
  const dir = mkdtempSync(join(tmpdir(), "notched-final-model-"));
  try {
    let given: string | undefined;
    let givenProvider: string | undefined;
    const fake = async (_input: unknown, _root: string, dependencies: SupervisorDependencies): Promise<SupervisorResult> => {
      given = dependencies.config?.model;
      givenProvider = dependencies.config?.provider;
      return { status: "OK", findings: [{ requirementId: "req", claimStatus: "PASS", status: "SUPPORTED", reason: "Supported.", evidenceRefs: [] }], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 }, evidenceTruncated: false, reasons: [] };
    };
    await runFinalReview({
      projectRoot: dir, stateDir: join(dir, "state"), runId: "run-1", attempt: 1, blockOn: "contradicted",
      ...(model ? { model } : {}),
      requirements: [{ id: "req", description: "Do it." }] as never,
      claims: [{ requirementId: "req", status: "PASS", summary: "Done." }] as never,
      checkRuns: [], events: [], workingTree: {},
      review: fake as never, dependencies: { config: CONFIG, getEnvironment: async () => keys },
    });
    const record = JSON.parse(readFileSync(join(dir, "state", "supervisor", "run-1.attempt-1.json"), "utf8"));
    return { given, givenProvider, record };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the claim check runs on the Profile's model choice: preferred model, else its kind, else the Supervisor's own", async () => {
  const preferred = await review({ kind: "fast", prefer: "vendor/preferred" });
  assert.equal(preferred.given, "vendor/preferred");
  assert.deepEqual(preferred.record.model, { kind: "fast", prefer: "vendor/preferred", used: "vendor/preferred", provider: "openrouter", why: "preferred" }, "the record says which model ran and why");

  // Never forced: without a key that reaches the preferred model, the kind's model runs and the record says so.
  const unreachable = await review({ kind: "fast", prefer: "vendor/preferred" }, {});
  assert.equal(unreachable.given, "vendor/fast");
  assert.deepEqual(unreachable.record.model, { kind: "fast", prefer: "vendor/preferred", used: "vendor/fast", provider: "openrouter", why: "kind", fellBack: true });

  const byKind = await review({ kind: "strong" });
  assert.equal(byKind.given, "vendor/strong");
  assert.equal(byKind.record.model.why, "kind");

  const unmapped = await review({ kind: "balanced" });
  assert.equal(unmapped.given, "vendor/default", "a kind this machine has not mapped falls back to the Supervisor's own model");
  assert.equal(unmapped.record.model.why, "default");

  const none = await review(undefined);
  assert.equal(none.given, "vendor/default", "without a Profile choice nothing changes");
  assert.equal("model" in none.record, false);
});

test("a v1 Profile step names the claim check's model with flat model and prefer settings, checked at setup", async () => {
  const library = mkdtempSync(join(tmpdir(), "notched-final-model-lib-"));
  try {
    const core = (await listLibrary({ libraryDir: library })).entries.find((entry) => entry.profileId === "core")!;
    const withSettings = (settings: Record<string, string>) => {
      const pkg = structuredClone(core.package);
      const strict = pkg.intensityVariants.find((item) => item.id === "strict")!;
      const step = strict.steps.find((item) => item.role === "supervisor" && item.settings?.review === "final")!;
      step.settings = { ...step.settings, ...settings };
      return setupForIntensity({ ...core, package: pkg }, "strict", library, "a test", { hasSettings: () => true });
    };
    const setup = withSettings({ model: "fast", prefer: "deepseek/deepseek-v4.1-flash-1017" });
    assert.deepEqual(setup.finalReview, { blockOn: "unverified", step: "final-review", model: { kind: "fast", prefer: "deepseek/deepseek-v4.1-flash-1017" } });
    assert.ok(setup.notes!.some((note) => /the claim check asks for a fast model, preferably deepseek\/deepseek-v4\.1-flash-1017/.test(note)));
    assert.match(setup.notes![0]!, /a fast model, preferably deepseek\/deepseek-v4\.1-flash-1017\)/);
    assert.deepEqual(withSettings({ model: "strong" }).finalReview, { blockOn: "unverified", step: "final-review", model: { kind: "strong" } });
    const pkg = structuredClone(core.package);
    pkg.intensityVariants.find((item) => item.id === "strict")!.steps.find((item) => item.settings?.review === "final")!.settings!.model = "fast";
    const node = compileV1Intensity(pkg, "strict").nodes.find((item) => item.builtin === "claims-review")!;
    assert.deepEqual(node.model, { kind: "fast" }, "the compiled flow (what Desktop shows) carries the choice too");
    assert.equal(compileV1Intensity(core.package, "strict").nodes.find((item) => item.builtin === "claims-review")!.model, undefined);
    assert.throws(() => withSettings({ model: "smartest" }), /model setting 'smartest'; a model kind is fast, balanced, strong/);
    assert.throws(() => withSettings({ model: "fast", prefer: "Not A Model!" }), /prefer setting 'Not A Model!', which is not a provider model id/);
    assert.throws(() => withSettings({ prefer: "vendor/x" }), /prefers a model but names no model kind/);
  } finally {
    rmSync(library, { recursive: true, force: true });
  }
});

test("Core 1.1 Strict prefers DeepSeek V4.1 Flash for the claim check; Core 1.0 stays as published", async () => {
  const library = mkdtempSync(join(tmpdir(), "notched-final-model-core-"));
  try {
    const entries = (await listLibrary({ libraryDir: library })).entries.filter((entry) => entry.profileId === "core");
    const setup = (version: string) => setupForIntensity(entries.find((entry) => entry.version === version)!, "strict", library, "a test", { hasSettings: () => true });
    assert.deepEqual(setup("1.1").finalReview, { blockOn: "unverified", step: "final-review", model: { kind: "fast", prefer: "deepseek/deepseek-v4.1-flash-1017" } });
    assert.deepEqual(setup("1.0").finalReview, { blockOn: "unverified", step: "final-review" });
    const editions = (version: string) => entries.find((entry) => entry.version === version)!.package.intensityVariants;
    for (const id of ["light", "standard"]) assert.deepEqual(editions("1.1").find((item) => item.id === id), editions("1.0").find((item) => item.id === id), `${id} is the same in both versions`);
  } finally {
    rmSync(library, { recursive: true, force: true });
  }
});

test("the claim check names its Profile step to the Supervisor, and Hosted's 'profile' answer means the preference was honoured", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-final-step-"));
  try {
    const seen: Array<unknown> = [];
    const fake = (modelFrom: "profile" | "kind") => async (_input: unknown, _root: string, dependencies: SupervisorDependencies): Promise<SupervisorResult> => {
      seen.push(dependencies.profileStep);
      return { status: "OK", findings: [], calls: [{ attempt: 1, providerId: "hosted", configuredModelId: "fast", answeredModelId: "fast", allowanceShare: 0.001, hostedModelFrom: modelFrom, durationMs: 1 }], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 }, evidenceTruncated: false, reasons: [] };
    };
    const run = async (runId: string, modelFrom: "profile" | "kind", extra: Record<string, string>) => {
      await runFinalReview({
        projectRoot: dir, stateDir: join(dir, "state"), runId, attempt: 1, blockOn: "contradicted",
        model: { kind: "fast", prefer: "vendor/preferred" }, ...extra,
        requirements: [] as never, claims: [] as never, checkRuns: [], events: [], workingTree: {},
        review: fake(modelFrom) as never, dependencies: { config: { ...CONFIG, provider: "hosted" }, getEnvironment: async () => ({ NOTCHED_HOSTED_TOKEN: "t" }) },
      });
      return JSON.parse(readFileSync(join(dir, "state", "supervisor", `${runId}.attempt-1.json`), "utf8")).model;
    };
    const honoured = await run("run-a", "profile", { profileId: "general", profileVersion: "1.0", stepId: "final-review" });
    assert.deepEqual(seen[0], { profileId: "general", version: "1.0", step: "final-review" });
    assert.equal(honoured.fellBack, undefined);
    assert.equal(honoured.hostedModelFrom, "profile");
    const defaulted = await run("run-b", "kind", { profileId: "general", profileVersion: "1.0", stepId: "final-review" });
    assert.equal(defaulted.fellBack, true);
    assert.equal(defaulted.hostedModelFrom, "kind");
    await run("run-c", "kind", { profileId: "general" });
    assert.equal(seen[2], undefined, "without a version and step nothing is named");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Jev looks first: claims it confirms skip the larger model, the rest go to it, and the receipt names both", async () => {
  const dir = mkdtempSync(join(tmpdir(), "notched-final-jev-"));
  try {
    let reviewed: string[] = [];
    const fake = async (input: { claims: Array<{ requirementId: string }> }): Promise<SupervisorResult> => {
      reviewed = input.claims.map((claim) => claim.requirementId);
      return { status: "OK", findings: [{ requirementId: "docs", claimStatus: "PASS", status: "CONTRADICTED", reason: "The README did not change.", evidenceRefs: [] }], calls: [], totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, durationMs: 0 }, evidenceTruncated: false, reasons: [] };
    };
    const jev = async () => ({ ran: true, confirmAt: 0.85, decisions: [{ requirementId: "codes", probability: 0.95, confirmed: true }, { requirementId: "docs", probability: 0.02, confirmed: false }], call: { model: "jev-1.14.0", inputTokens: 800, outputTokens: 20, durationMs: 400 } });
    const outcome = await runFinalReview({
      projectRoot: dir, stateDir: join(dir, "state"), runId: "run-1", attempt: 1, blockOn: "contradicted",
      requirements: [{ id: "codes", description: "Add codes." }, { id: "docs", description: "Document them." }] as never,
      claims: [{ requirementId: "codes", status: "PASS", summary: "Added." }, { requirementId: "docs", status: "PASS", summary: "Documented." }] as never,
      checkRuns: [], events: [], workingTree: {},
      review: fake as never, jev: jev as never, dependencies: { config: CONFIG, getEnvironment: async () => ({ OPENROUTER_API_KEY: "k" }) },
    });
    assert.deepEqual(reviewed, ["docs"], "the larger model sees only what Jev did not confirm");
    assert.equal(outcome.evaluators.results.find((item) => item.id === "supervisor-contradictions")?.result.status, "FAIL", "a Jev 'no' still needs the larger model to contradict");
    assert.deepEqual(outcome.findings?.map((item) => [item.requirementId, item.status]), [["docs", "CONTRADICTED"], ["codes", "SUPPORTED"]]);
    assert.ok(outcome.limitations.some((line) => /Jev alone confirmed 1 PASS claim/.test(line)));
    assert.equal(outcome.review?.calls[0]?.provider, "jev");
    const record = JSON.parse(readFileSync(join(dir, "state", "supervisor", "run-1.attempt-1.json"), "utf8"));
    assert.equal(record.jev.decisions.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
