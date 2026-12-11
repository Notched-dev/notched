import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { canonicalizeJson } from "@notched/contracts";
import { createLocalReceipt, verifyLocalReceipt, type LocalReceiptInput } from "@notched/receipts";

const HASH = `sha256:${"a".repeat(64)}`;

function input(): Record<string, any> {
  return {
    runId: "run-1",
    execution: {
      startedAt: "2026-11-28T10:00:00.000Z",
      completedAt: "2026-11-28T10:05:00.000Z",
      agent: { id: "codex" },
      adapter: { id: "codex", version: "0.1.0" },
      runtimeVersion: "test",
    },
    profile: { id: "local-review", version: "1.0", intensityId: "balanced", packageHash: HASH },
    requirements: [{ id: "req-a", status: "PASS", summary: "Done.", evidenceRefs: ["evidence:a"], required: true }],
    rules: [],
    evaluators: [],
    evidence: [{ ref: "evidence:a", sha256: HASH }],
    gate: { expected: [{ id: "req-a", source: "requirement" }], verdict: "PASS", summary: "ok" },
    limitations: [],
    steps: [{ id: "s1", startedAt: "2026-11-28T10:00:00.000Z", completedAt: "2026-11-28T10:01:00.000Z", status: "PASS" }],
  };
}
const create = (value: unknown) => createLocalReceipt(value as LocalReceiptInput);

/** Recomputes the digest the way an attacker with write access could. */
function rehash(envelope: any): any {
  envelope.integrity.digest = `sha256:${createHash("sha256").update(canonicalizeJson(envelope.receipt), "utf8").digest("hex")}`;
  return envelope;
}

test("a created receipt verifies and states the digest's limits", () => {
  const envelope = create(input());
  assert.equal(envelope.receipt.schemaVersion, "1.1");
  assert.deepEqual(envelope.receipt.evidence[0]?.provenance, { kind: "caller-reported" });
  const result = verifyLocalReceipt(envelope);
  assert.equal(result.valid, true, result.reason);
  assert.match(result.reason, /does not prevent deliberate tampering/);
});

test("caller cannot forge notched-observed provenance", () => {
  const value = input();
  value.evidence[0].provenance = { kind: "notched-observed", checkId: "fake", argv: ["pnpm", "test"], status: "PASS", exitCode: 0, durationMs: 4, outputTruncated: false };
  assert.throws(() => create(value), /cannot claim notched-observed/);
});

test("legacy 1.0 receipt verifies and presents its evidence as caller-reported", () => {
  const envelope: any = create(input());
  envelope.receipt.schemaVersion = "1.0";
  delete envelope.receipt.verification;
  envelope.receipt.evidence = envelope.receipt.evidence.map(({ provenance, ...item }: any) => item);
  rehash(envelope);
  const result = verifyLocalReceipt(envelope);
  assert.equal(result.valid, true, result.reason);
  assert.deepEqual(result.evidenceProvenance, [{ ref: "evidence:a", kind: "caller-reported" }]);
});

test("a 1.2 gated receipt carries its outcome and verifies", () => {
  const envelope = create({ ...input(), outcome: { kind: "gated" } });
  assert.equal(envelope.receipt.schemaVersion, "1.2");
  assert.deepEqual(envelope.receipt.outcome, { kind: "gated" });
  assert.equal(verifyLocalReceipt(envelope).valid, true);
});

test("a 1.2 not-checked receipt is UNKNOWN, has no verification, and verifies", () => {
  const value = input();
  value.outcome = { kind: "not-checked", reason: "no-change" };
  value.gate = { expected: [{ id: "req-a", source: "requirement" }], verdict: "UNKNOWN", summary: "Not checked: nothing changed during this run." };
  value.requirements = [{ id: "req-a", status: "UNKNOWN", summary: "Not checked.", evidenceRefs: [], required: true }];
  delete value.verification;
  const envelope = create(value);
  assert.equal(envelope.receipt.schemaVersion, "1.2");
  assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "no-change" });
  assert.equal(envelope.receipt.gate.verdict, "UNKNOWN");
  assert.equal(verifyLocalReceipt(envelope).valid, true);
});

test("a 1.2 receipt without an outcome is rejected", () => {
  const envelope: any = create({ ...input(), outcome: { kind: "gated" } });
  delete envelope.receipt.outcome;
  rehash(envelope);
  assert.equal(verifyLocalReceipt(envelope).valid, false);
});

test("a hand-edited 1.2 not-checked receipt with PASS is rejected", () => {
  const value = input();
  value.outcome = { kind: "not-checked", reason: "no-checks" };
  value.gate = { expected: [{ id: "req-a", source: "requirement" }], verdict: "UNKNOWN", summary: "Not checked." };
  value.requirements = [{ id: "req-a", status: "UNKNOWN", summary: "Not checked.", evidenceRefs: [], required: true }];
  const envelope: any = create(value);
  envelope.receipt.gate.verdict = "PASS";
  rehash(envelope);
  assert.equal(verifyLocalReceipt(envelope).valid, false);
});

test("a not-checked receipt cannot carry verification results", () => {
  const value = input();
  value.outcome = { kind: "not-checked", reason: "session-ended" };
  value.gate = { expected: [{ id: "req-a", source: "requirement" }], verdict: "UNKNOWN", summary: "Not checked." };
  value.requirements = [{ id: "req-a", status: "UNKNOWN", summary: "Not checked.", evidenceRefs: [], required: true }];
  const envelope: any = create(value);
  envelope.receipt.verification = [{ id: "check", status: "PASS", summary: "ok", evidenceRefs: [], required: true }];
  envelope.receipt.gate.expected.push({ id: "check", source: "verification" });
  rehash(envelope);
  assert.equal(verifyLocalReceipt(envelope).valid, false);
});

test("creation rejects unknown fields at any depth", () => {
  for (const mutate of [
    (i: any) => { i.extra = true; },
    (i: any) => { i.execution.apiKey = "x"; },
    (i: any) => { i.requirements[0].source = "requirement"; },
    (i: any) => { i.profile.instructions = "secret prompt"; },
    (i: any) => { i.steps[0].note = "x"; },
    (i: any) => { i.schemaVersion = "1.0"; },
    (i: any) => { i.execution.mode = "hosted"; },
  ]) {
    const i = input();
    mutate(i);
    assert.throws(() => create(i));
  }
});

test("creation rejects non-string values where strings are required", () => {
  for (const mutate of [
    (i: any) => { i.execution.model = { apiKey: "x" }; },
    (i: any) => { i.execution.runtimeVersion = 5; },
    (i: any) => { i.limitations = [{ env: "x" }]; },
    (i: any) => { i.requirements[0].claim = ["x"]; },
    (i: any) => { i.evidence[0].mediaType = 1; },
    (i: any) => { i.execution.agent.version = ""; },
  ]) {
    const i = input();
    mutate(i);
    assert.throws(() => create(i));
  }
});

test("creation rejects inconsistent references and step cycles", () => {
  for (const mutate of [
    (i: any) => { i.requirements[0].evidenceRefs = ["evidence:missing"]; },
    (i: any) => { i.requirements[0].required = false; },
    (i: any) => { i.steps[0].parentId = "s1"; },
    (i: any) => {
      i.steps = [
        { ...i.steps[0], id: "a", parentId: "b" },
        { ...i.steps[0], id: "b", parentId: "a" },
      ];
    },
    (i: any) => { i.evaluators = [{ id: "e1", result: { ...i.requirements[0], id: "e2", evidenceRefs: [] } }]; },
  ]) {
    const i = input();
    mutate(i);
    assert.throws(() => create(i));
  }
});

test("undefined optional properties are treated as absent", () => {
  const i = input();
  i.flowId = undefined;
  i.execution.model = undefined;
  assert.equal(verifyLocalReceipt(create(i)).valid, true);
});

test("creation records the supplied Gate verdict without recomputing it", () => {
  const i = input();
  i.requirements[0].status = "FAIL";
  assert.equal(create(i).receipt.gate.verdict, "PASS");
});

test("verification rejects content edits", () => {
  const envelope: any = create(input());
  envelope.receipt.gate.verdict = "FAIL";
  assert.equal(verifyLocalReceipt(envelope).valid, false);
});

test("verification rejects schema violations even when the digest is recomputed", () => {
  for (const mutate of [
    (e: any) => { e.receipt.attested = true; },
    (e: any) => { e.receipt.profile.instructions = "secret prompt"; },
    (e: any) => { e.receipt.limitations.push({ secret: "x" }); },
    (e: any) => { e.receipt.requirements[0].status = "pass"; },
  ]) {
    const envelope = create(input());
    mutate(envelope);
    assert.equal(verifyLocalReceipt(rehash(envelope)).valid, false);
  }
});

test("a deliberately edited and rehashed receipt still verifies: the digest is not tamper-proof", () => {
  const envelope: any = create(input());
  envelope.receipt.gate.summary = "edited";
  assert.equal(verifyLocalReceipt(rehash(envelope)).valid, true);
});

test("malformed envelopes return invalid instead of throwing", () => {
  const good: any = create(input());
  for (const value of [
    null,
    "x",
    [],
    {},
    { receipt: good.receipt },
    { ...good, extra: 1 },
    { ...good, integrity: { ...good.integrity, digest: 7 } },
    { ...good, integrity: { ...good.integrity, note: "x" } },
    { ...good, attestation: { status: "none", reason: "other" } },
    { ...good, receipt: { ...good.receipt, execution: null } },
    { ...good, receipt: { ...good.receipt, steps: "x" } },
  ]) {
    const result = verifyLocalReceipt(value);
    assert.equal(result.valid, false, JSON.stringify(value)?.slice(0, 80));
  }
});
