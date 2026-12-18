import assert from "node:assert/strict";
import { test } from "node:test";
import { jevDecisions } from "@notched/models";
import { screenClaimsWithJev, withoutConfirmed } from "../src/jevScreen.js";
import type { SupervisorInput } from "../src/supervisor.js";

const input: SupervisorInput = {
  requirements: [
    { id: "codes", description: "total() applies SAVE10 and FIVEOFF" },
    { id: "docs", description: "README documents the codes" },
    { id: "lint", description: "Lint passes" },
  ],
  claims: [
    { requirementId: "codes", status: "PASS", summary: "Added the codes." },
    { requirementId: "docs", status: "PASS", summary: "Documented them." },
    { requirementId: "lint", status: "FAIL", summary: "Lint fails." },
  ],
  evidence: { changedFiles: ["src/cart.js"], diff: "+const CODES = {}", diffTruncated: false, checks: [], toolEvents: [] },
};
const withKey = async () => ({ JEV_API_KEY: "test-key" });

test("Jev confirms confident PASS claims, escalates the rest, and asks about PASS claims only, in one call", async () => {
  let calls = 0;
  let asked: Record<string, string> = {};
  const decide: typeof jevDecisions = async (request) => {
    calls++;
    asked = request.questions;
    return { probabilities: { q1: 0.93, q2: 0.4 }, usage: { inputTokens: 800, outputTokens: 20 }, modelId: "jev-1.14.0" };
  };
  const result = await screenClaimsWithJev(input, { projectRoot: ".", getEnvironment: withKey, decide });
  assert.equal(calls, 1);
  assert.deepEqual(Object.keys(asked), ["q1", "q2"]);
  assert.match(asked.q1!, /total\(\) applies SAVE10/);
  assert.match(asked.q1!, /not because the agent says so/);
  assert.deepEqual(result.decisions.map((item) => [item.requirementId, item.confirmed]), [["codes", true], ["docs", false]]);
  assert.equal(result.call?.model, "jev-1.14.0");

  const rest = withoutConfirmed(input, result);
  assert.deepEqual(rest.requirements.map((item) => item.id), ["docs", "lint"]);
  assert.deepEqual(rest.claims.map((item) => item.requirementId), ["docs", "lint"]);
});

test("Jev does not run without its key, on a shortened diff, or with no PASS claims; a failed call escalates everything", async () => {
  const decide: typeof jevDecisions = async () => { throw new Error("should not be called"); };
  assert.equal((await screenClaimsWithJev(input, { projectRoot: ".", getEnvironment: async () => ({}), decide })).reason, "no Jev key or Notched Hosted sign-in");
  assert.equal((await screenClaimsWithJev({ ...input, evidence: { ...input.evidence, diffTruncated: true } }, { projectRoot: ".", getEnvironment: withKey, decide })).reason, "the diff was shortened");
  assert.equal((await screenClaimsWithJev({ ...input, claims: [] }, { projectRoot: ".", getEnvironment: withKey, decide })).reason, "no PASS claims");
  const big = { ...input, evidence: { ...input.evidence, diff: "x".repeat(70_000) } };
  assert.match((await screenClaimsWithJev(big, { projectRoot: ".", getEnvironment: withKey, decide })).reason ?? "", /too large/);

  const failed = await screenClaimsWithJev(input, { projectRoot: ".", getEnvironment: withKey, decide: async () => { throw new Error("Jev request failed (HTTP 529)."); } });
  assert.equal(failed.ran, false);
  assert.match(failed.reason ?? "", /529/);
  assert.equal(withoutConfirmed(input, failed), input);
});

test("A Jev 'no' is never a verdict: it only sends the claim on to the larger model", async () => {
  const result = await screenClaimsWithJev(input, { projectRoot: ".", getEnvironment: withKey, decide: async () => ({ probabilities: { q1: 0.01, q2: 0.02 }, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "jev" }) });
  assert.equal(result.decisions.every((item) => !item.confirmed), true);
  assert.equal(withoutConfirmed(input, result), input);
});

test("Council's own probe question is asked for a to-do that has one; the generic question otherwise", async () => {
  let asked: Record<string, string> = {};
  const decide: typeof jevDecisions = async (request) => { asked = request.questions; return { probabilities: { q1: 0.9, q2: 0.9 }, usage: { inputTokens: 1, outputTokens: 1 }, modelId: "jev" }; };
  await screenClaimsWithJev(input, { projectRoot: ".", getEnvironment: withKey, decide, probes: { codes: "Does `total()` in src/cart.js look up SAVE10 and FIVEOFF?" } });
  assert.match(asked.q1!, /Does `total\(\)` in src\/cart\.js look up SAVE10/);
  assert.match(asked.q2!, /clearly show that this requirement is done/);
});
