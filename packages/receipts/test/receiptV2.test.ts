import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  commitmentValue,
  createLocalReceipt,
  createReceiptEnvelopeV2,
  ed25519Signer,
  ed25519Verifier,
  receiptDigestV2,
  receiptV2FromV1,
  receiptV2JsonSchema,
  signReceiptV2,
  verifyLocalReceipt,
  verifyReceiptV2,
  type ReceiptEnvelopeV2,
  type ReceiptV2,
} from "@notched/receipts";

const HASH = (digit: string) => `sha256:${digit.repeat(64)}`;

function example(): ReceiptV2 {
  return {
    schemaVersion: "2.0",
    receiptId: "3f2b8c1e-5d4a-4b6f-9e21-7a0c9d8e6f10",
    run: { id: "run-1", attempt: 2, flowId: "flow-1", previousReceipt: HASH("a") },
    producer: { kind: "notched-core", name: "notched", version: "0.1.0" },
    mode: "local",
    outcome: { kind: "gated" },
    time: { startedAt: "2026-12-03T10:00:00.000Z", completedAt: "2026-12-03T10:05:00.000Z" },
    agent: { id: "claude-code", adapter: { id: "claude-code", version: "0.1.0" } },
    profile: { id: "core", version: "1.1", intensityId: "strict", packageHash: HASH("b") },
    steps: [
      { id: "council", kind: "council", executor: "local", startedAt: "2026-12-03T10:00:00.000Z", completedAt: "2026-12-03T10:00:04.000Z", status: "PASS", calls: [{ provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017", inputTokens: 1200, outputTokens: 300, billing: { kind: "own-key", costUsd: 0.0004 } }] },
      { id: "checks", kind: "checks", executor: "local", startedAt: "2026-12-03T10:04:00.000Z", completedAt: "2026-12-03T10:04:30.000Z", status: "PASS" },
    ],
    requirements: [{ id: "fix-paging", status: "PASS", summary: "Reported fixed.", evidenceRefs: ["agent-report:run-1"], required: true }],
    rules: [],
    evaluators: [],
    verification: [{ id: "unit", status: "PASS", summary: "Notched ran check 'unit' successfully.", evidenceRefs: [".notched/evidence/run-1/unit.log"], required: true }],
    evidence: [
      { ref: "agent-report:run-1", sha256: HASH("c"), mediaType: "application/json", provenance: { kind: "caller-reported" } },
      { ref: ".notched/evidence/run-1/unit.log", sha256: HASH("d"), mediaType: "text/plain", keptUntil: "2027-01-02T10:05:00.000Z", provenance: { kind: "notched-observed", checkId: "unit", argv: ["pnpm", "test"], status: "PASS", exitCode: 0, durationMs: 30000, outputTruncated: false } },
    ],
    commitments: [{ subject: "prompt", scheme: "hmac-sha256", value: commitmentValue(Buffer.alloc(32, 7), "fix paging") }],
    gate: { expected: [{ id: "fix-paging", source: "requirement" }, { id: "unit", source: "verification" }], verdict: "PASS", summary: "All required findings passed." },
    limitations: [{ code: "requirements-self-reported", text: "Requirement results are reported by the agent and not verified by Notched." }],
  };
}

/** An envelope around content this code would not write itself (a newer minor), digested as a newer writer would. */
function foreign(receipt: Record<string, unknown>): ReceiptEnvelopeV2 {
  return { format: "notched.receipt/2", receipt: receipt as unknown as ReceiptV2, integrity: { algorithm: "sha256", canonicalization: "RFC8785", digest: receiptDigestV2(receipt as unknown as ReceiptV2) }, signatures: [] };
}

test("a 2.0 receipt verifies, is fully understood, and says what it does not establish", async () => {
  const envelope = createReceiptEnvelopeV2(example());
  const result = await verifyReceiptV2(JSON.parse(JSON.stringify(envelope)));
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.integrity, "match");
  assert.equal(result.understood, "full");
  assert.equal(result.verdictForReader, "PASS");
  assert.match(result.reason, /No signatures/);
  assert.match(result.reason, /does not show that the work/);
});

test("changed content no longer matches its digest, and the reader shows UNKNOWN", async () => {
  const envelope = createReceiptEnvelopeV2(example()) as unknown as { receipt: { gate: { verdict: string } } };
  envelope.receipt.gate.verdict = "FAIL";
  const result = await verifyReceiptV2(envelope);
  assert.equal(result.valid, false);
  assert.equal(result.integrity, "mismatch");
  assert.equal(result.verdictForReader, "UNKNOWN");
});

test("several issuers sign one receipt independently; unknown keys are not-checked, bad signatures invalidate", async () => {
  const device = generateKeyPairSync("ed25519");
  const notched = generateKeyPairSync("ed25519");
  let envelope = createReceiptEnvelopeV2(example());
  envelope = await signReceiptV2(envelope, ed25519Signer({ kind: "device", id: "laptop-1" }, "device-2026", device.privateKey), new Date("2026-12-03T10:06:00.000Z"));
  envelope = await signReceiptV2(envelope, ed25519Signer({ kind: "notched", id: "notched.dev" }, "notched-2026-12", notched.privateKey));
  const both = ed25519Verifier({ "device-2026": device.publicKey, "notched-2026-12": notched.publicKey.export({ type: "spki", format: "pem" }).toString() });

  const all = await verifyReceiptV2(envelope, { verifySignature: both });
  assert.equal(all.valid, true, all.reason);
  assert.deepEqual(all.signatures.map((item) => item.result), ["valid", "valid"]);
  assert.equal(all.signatures[0]!.signedAt, "2026-12-03T10:06:00.000Z");

  const one = await verifyReceiptV2(envelope, { verifySignature: ed25519Verifier({ "device-2026": device.publicKey }) });
  assert.deepEqual(one.signatures.map((item) => item.result), ["valid", "not-checked"]);
  assert.equal(one.valid, true);

  // The signing time and issuer are covered: changing either breaks the signature.
  const moved = structuredClone(envelope);
  moved.signatures[0]!.signedAt = "2025-01-01T00:00:00.000Z";
  assert.deepEqual((await verifyReceiptV2(moved, { verifySignature: both })).signatures.map((item) => item.result), ["invalid", "valid"]);
  const renamed = structuredClone(envelope);
  renamed.signatures[1]!.issuer.id = "someone-else";
  const renamedResult = await verifyReceiptV2(renamed, { verifySignature: both });
  assert.equal(renamedResult.valid, false);
  assert.equal(renamedResult.verdictForReader, "UNKNOWN");
});

test("a newer 2.x minor is read: unknown fields and values are reported, not fatal; PASS/FAIL/UNKNOWN never gain members", async () => {
  const newer = {
    ...example(),
    schemaVersion: "2.3",
    attestationHints: { note: "added in 2.3" },
    steps: [{ ...example().steps[0]!, executor: "edge", calls: [{ provider: "x", model: "y", billing: { kind: "voucher", code: "z" } }] }, example().steps[1]!],
  };
  newer.mode = "mixed";
  const result = await verifyReceiptV2(foreign(newer));
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.understood, "partial");
  assert.ok(result.notUnderstood.includes("receipt.attestationHints"));
  assert.ok(result.notUnderstood.some((item) => item.includes('executor = "edge"')));
  assert.ok(result.notUnderstood.some((item) => item.includes('billing.kind = "voucher"')));
  assert.equal(result.verdictForReader, "PASS");

  const strange = foreign({ ...example(), schemaVersion: "2.3", gate: { ...example().gate, verdict: "MOSTLY" } });
  assert.equal((await verifyReceiptV2(strange)).valid, false);

  // The same unknown field in a receipt of this code's own minor is an error.
  const sameMinor = await verifyReceiptV2(foreign({ ...example(), attestationHints: {} }));
  assert.equal(sameMinor.valid, false);
  assert.match(sameMinor.reason, /attestationHints is not part of this receipt format/);
});

test("extensions: unknown ones are partial; an unknown critical one makes the verdict UNKNOWN for this reader", async () => {
  const withExtension = { ...example(), extensions: { "acme.billing": { costCenter: "R&D" } } };
  const plain = await verifyReceiptV2(createReceiptEnvelopeV2(withExtension));
  assert.equal(plain.understood, "partial");
  assert.equal(plain.verdictForReader, "PASS");

  const critical = createReceiptEnvelopeV2({ ...withExtension, critical: ["acme.billing"] }, ["acme.billing"]);
  const unknownCritical = await verifyReceiptV2(critical);
  assert.equal(unknownCritical.valid, true);
  assert.equal(unknownCritical.understood, "none");
  assert.equal(unknownCritical.verdictForReader, "UNKNOWN");
  assert.equal((await verifyReceiptV2(critical, { knownExtensions: ["acme.billing"] })).verdictForReader, "PASS");

  assert.throws(() => createReceiptEnvelopeV2({ ...withExtension, critical: ["acme.billing"] }), /Critical extension 'acme.billing' is not one this writer knows/);
  assert.throws(() => createReceiptEnvelopeV2({ ...example(), critical: ["acme.missing"] }), /not in receipt.extensions/);
  assert.throws(() => createReceiptEnvelopeV2({ ...example(), extensions: { billing: {} } }), /dotted name/);
});

test("rules between fields: mode summarises executors; not-checked is never PASS; observed evidence matches verification", () => {
  const hosted = example();
  hosted.steps[1]!.executor = "hosted";
  assert.throws(() => createReceiptEnvelopeV2(hosted), /use mixed/);
  assert.doesNotThrow(() => createReceiptEnvelopeV2({ ...hosted, mode: "mixed" }));
  assert.throws(() => createReceiptEnvelopeV2({ ...example(), mode: "mixed" }), /fewer than two places/);
  assert.throws(() => createReceiptEnvelopeV2({ ...example(), outcome: { kind: "not-checked", reason: "no-change" } }), /must have gate.verdict UNKNOWN/);
  const mismatch = example();
  mismatch.verification[0]!.status = "FAIL";
  assert.throws(() => createReceiptEnvelopeV2(mismatch), /does not match a required verification finding/);
  assert.throws(() => createReceiptEnvelopeV2({ ...example(), schemaVersion: "2.1" }), /writes receipt 2.0/);
  assert.throws(() => createReceiptEnvelopeV2({ ...example(), prompt: "secret" } as ReceiptV2), /receipt.prompt is not part/);
});

test("commitments are salted: the same prompt under another salt gives another value", () => {
  const salt = Buffer.alloc(32, 1);
  assert.equal(commitmentValue(salt, "fix paging"), commitmentValue(salt, "fix paging"));
  assert.notEqual(commitmentValue(salt, "fix paging"), commitmentValue(Buffer.alloc(32, 2), "fix paging"));
  assert.match(commitmentValue(salt, "x"), /^sha256:[0-9a-f]{64}$/);
  assert.throws(() => commitmentValue(Buffer.alloc(8), "x"), /at least 16 bytes/);
});

test("everything a 1.x receipt records maps into 2.0, and the 1.x receipt stays the original", async () => {
  const v1 = createLocalReceipt({
    runId: "run-9-attempt-3",
    flowId: "flow-9",
    outcome: { kind: "not-checked", reason: "no-change" },
    execution: { startedAt: "2026-12-03T09:00:00.000Z", completedAt: "2026-12-03T09:01:00.000Z", agent: { id: "codex", version: "1.2" }, adapter: { id: "codex", version: "0.1.0" }, runtimeVersion: "1.2", model: "gpt-x", provider: "openai" },
    profile: { id: "core", version: "1.0", intensityId: "light", packageHash: HASH("e") },
    requirements: [],
    rules: [],
    evaluators: [],
    evidence: [],
    gate: { expected: [], verdict: "UNKNOWN", summary: "Not checked: nothing changed during this run." },
    limitations: ["Nobody ran checks."],
    steps: [{ id: "s1", startedAt: "2026-12-03T09:00:00.000Z", completedAt: "2026-12-03T09:00:30.000Z", status: "UNKNOWN" }],
  });
  assert.equal(verifyLocalReceipt(v1).valid, true);
  const converted = receiptV2FromV1(v1.receipt, { receiptId: "9b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d", oldDigest: v1.integrity.digest, producerVersion: "0.1.0" });
  const envelope = createReceiptEnvelopeV2(converted);
  const result = await verifyReceiptV2(envelope);
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.verdictForReader, "UNKNOWN");
  assert.equal(envelope.receipt.run.attempt, 3);
  assert.deepEqual(envelope.receipt.outcome, { kind: "not-checked", reason: "no-change" });
  assert.deepEqual(envelope.receipt.steps.at(-1)!.calls, [{ provider: "openai", model: "gpt-x", billing: { kind: "unknown" } }]);
  assert.ok(envelope.receipt.limitations.some((item) => item.code === "converted-from-v1" && item.text.includes(v1.integrity.digest)));
  // 1.x and 2.x verifiers each refuse the other's envelope instead of misreading it.
  assert.equal(verifyLocalReceipt(envelope).valid, false);
  assert.equal((await verifyReceiptV2(v1)).valid, false);
});

test("the published JSON Schema is the one generated from the spec", () => {
  const published = JSON.parse(readFileSync(new URL("../schema/receipt-2.0.schema.json", import.meta.url), "utf8"));
  assert.deepEqual(published, receiptV2JsonSchema());
  const receiptSchema = (published as { $defs: { receipt: { required: string[]; additionalProperties: boolean } } }).$defs.receipt;
  assert.equal(receiptSchema.additionalProperties, false);
  for (const field of ["schemaVersion", "receiptId", "run", "producer", "mode", "outcome", "gate", "limitations"]) assert.ok(receiptSchema.required.includes(field), field);
});
