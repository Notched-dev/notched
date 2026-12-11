import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { completeLocalRun, prepareLocalRun, type LocalRunReport } from "../src/localRun.js";
import type { AdapterDescriptor } from "@notched/contracts";

test("a failing observed check makes Gate FAIL despite caller PASS", async () => {
  const root = await mkdtemp(join(tmpdir(), "notched-core-check-"));
  try {
    await writeFile(join(root, "notched.config.json"), JSON.stringify({
      schemaVersion: "notched.checks/1",
      checks: [{ id: "unit-tests", command: [process.execPath, "-e", "process.exit(3)"], timeoutMs: 5000, supportsRequirements: ["req-tests"] }],
    }));
    const profile = {
      schemaVersion: "notched.profile/1" as const,
      id: "test-profile", version: "1.0", displayName: "Test", defaultIntensityId: "standard",
      intensityVariants: [{ id: "standard", label: "Standard", steps: [{ id: "build", role: "builder" as const, instruction: "Build", mandatory: true, requiredCapabilities: [] }] }],
    };
    const adapter: AdapterDescriptor = { id: "test", version: "1", runtimeVersion: "node", executionMode: "local", capabilities: [] };
    const prepared = prepareLocalRun({ profile, selection: { profileId: profile.id, version: profile.version }, adapter, runId: "run-test" });
    const report: LocalRunReport = {
      completedAt: new Date().toISOString(), agent: { id: "test" },
      requirements: { declared: [{ id: "req-tests", description: "Tests pass", mandatory: true }], results: [{ id: "req-tests", status: "PASS", summary: "Caller says pass", evidenceRefs: ["caller:tests"], required: true }] },
      rules: { declared: [], results: [] }, evaluators: { planned: [], results: [] },
      evidence: [{ ref: "caller:tests", sha256: `sha256:${"a".repeat(64)}` }], steps: [], limitations: [],
    };
    const receipt = await completeLocalRun(prepared, report, root);
    assert.equal(receipt.receipt.gate.verdict, "FAIL");
    assert.equal(receipt.receipt.verification?.[0]?.status, "FAIL");
    assert.equal(receipt.receipt.evidence.find((entry) => entry.ref.includes("unit-tests"))?.provenance?.kind, "notched-observed");
  } finally { await rm(root, { recursive: true, force: true }); }
});
