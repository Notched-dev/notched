import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { estimateProfileBench, verifyProfileBenchTasks } from "../src/profileBench.js";

describe("Profile benchmark planning", () => {
  it("estimates each edition/task/repetition invocation and marks larger runs", () => {
    const result = estimateProfileBench({ editionIds: ["light", "standard"], taskIds: ["bug-url-join", "bug-port-parser", "feature-retry-once"], repetitions: 3, perRunEstimateUsd: 0.02, perRunLimitUsd: 0.05, totalLimitUsd: 1.08 });
    assert.equal(result.invocations, 18);
    assert.equal(result.totalEstimateUsd, 0.36);
    assert.equal(result.needsApproval, true);
  });

  it("stops before a matrix exceeds its budget", () => {
    assert.throws(() => estimateProfileBench({ editionIds: ["light", "standard"], taskIds: ["bug-url-join"], repetitions: 3, perRunEstimateUsd: 0.1, perRunLimitUsd: 0.1, totalLimitUsd: 0.59 }), /exceeds the total budget/);
    const pinned = estimateProfileBench({ editionIds: ["notched/core-general-standard@1.0"], taskIds: ["bug-url-join"], repetitions: 3, perRunEstimateUsd: 0.1, perRunLimitUsd: 0.1, totalLimitUsd: 1 });
    assert.deepEqual(pinned.editionIds, ["notched/core-general-standard@1.0"]);
    assert.throws(() => estimateProfileBench({ editionIds: ["notched/core@1"], taskIds: ["bug-url-join"], repetitions: 3, perRunEstimateUsd: 0.1, perRunLimitUsd: 0.1, totalLimitUsd: 1 }), /edition IDs/);
  });
});

describe("Profile benchmark task set", () => {
  it("has reference solutions that pass and starters that fail hidden checks", async () => {
    const result = await verifyProfileBenchTasks(process.cwd());
    assert.equal(result.total, 10);
    assert.equal(result.referencePassed, 10, JSON.stringify(result.checks));
    assert.equal(result.starterFailed, 10, JSON.stringify(result.checks));
  });
});
