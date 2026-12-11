import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateGate, type GateEvaluationInput } from "@notched/verification";

const expected = [{ id: "req-a", source: "requirement" as const }];
const finding = (overrides: Record<string, unknown> = {}) => ({
  id: "req-a",
  source: "requirement",
  status: "PASS",
  summary: "Checked.",
  evidenceRefs: ["evidence:a"],
  required: true,
  ...overrides,
});
const gate = (findings: unknown[], exp: unknown[] = expected) =>
  evaluateGate({ expected: exp, findings } as unknown as GateEvaluationInput);

test("a well-formed evidenced PASS passes", () => {
  assert.equal(gate([finding()]).verdict, "PASS");
});

test("an unrecognized status can never PASS", () => {
  for (const status of ["pass", "fail", "SKIPPED", "", 1, null]) {
    const result = gate([finding({ status })]);
    assert.notEqual(result.verdict, "PASS", `status ${JSON.stringify(status)}`);
  }
});

test("malformed evidence, required, or source fields cannot PASS", () => {
  assert.equal(gate([finding({ evidenceRefs: "evidence:a" })]).verdict, "UNKNOWN");
  assert.equal(gate([finding({ evidenceRefs: [""] })]).verdict, "UNKNOWN");
  assert.equal(gate([finding({ required: "true" })]).verdict, "UNKNOWN");
  assert.equal(gate([finding({ source: "requirements" })]).verdict, "UNKNOWN");
  assert.equal(gate([null]).verdict, "UNKNOWN");
});

test("a malformed finding that reports FAIL still fails", () => {
  assert.equal(gate([finding({ status: "FAIL", evidenceRefs: "x" })]).verdict, "FAIL");
});

test("a required FAIL wins over a duplicate PASS in either order", () => {
  assert.equal(gate([finding(), finding({ status: "FAIL" })]).verdict, "FAIL");
  assert.equal(gate([finding({ status: "FAIL" }), finding()]).verdict, "FAIL");
});

test("duplicate PASS findings remain UNKNOWN", () => {
  assert.equal(gate([finding(), finding()]).verdict, "UNKNOWN");
});

test("missing, unevidenced, optional, and empty expectations are UNKNOWN", () => {
  assert.equal(gate([]).verdict, "UNKNOWN");
  assert.equal(gate([finding({ evidenceRefs: [] })]).verdict, "UNKNOWN");
  assert.equal(gate([finding({ required: false })]).verdict, "UNKNOWN");
  assert.equal(gate([finding()], []).verdict, "UNKNOWN");
});

test("a Rule marked optional is UNKNOWN", () => {
  const rule = [{ id: "rule-a", source: "rule" }];
  assert.equal(gate([finding({ id: "rule-a", source: "rule", required: false })], rule).verdict, "UNKNOWN");
});

test("an undeclared required FAIL fails the Gate", () => {
  assert.equal(gate([finding(), finding({ id: "req-b", status: "FAIL" })]).verdict, "FAIL");
});

test("malformed expectations cannot PASS", () => {
  assert.equal(gate([finding()], [...expected, { id: "", source: "requirement" }]).verdict, "UNKNOWN");
  assert.equal(gate([finding()], [...expected, { id: "x", source: "bogus" }]).verdict, "UNKNOWN");
});

test("non-array top-level input is rejected", () => {
  assert.throws(() => evaluateGate({ expected: "x", findings: [] } as unknown as GateEvaluationInput));
});
