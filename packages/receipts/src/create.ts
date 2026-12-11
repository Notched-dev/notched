import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { canonicalizeJson } from "@notched/contracts";
import { validateReceiptContent } from "./schema.js";
import type { LocalReceiptEnvelope, NotchedReceipt } from "./types.js";
import { assertObservedCheckRun } from "@notched/checks/internal";
import type { CheckRunResult } from "@notched/checks";

export type LocalReceiptInput = Omit<NotchedReceipt, "schemaVersion" | "runId" | "execution"> & {
  runId?: string;
  execution: Omit<NotchedReceipt["execution"], "mode">;
};

export interface LocalReceiptVerification {
  valid: boolean;
  reason: string;
  evidenceProvenance?: Array<{ ref: string; kind: "caller-reported" | "notched-observed" }>;
}

const ENVELOPE_KEYS = new Set(["receipt", "integrity", "attestation"]);
const INTEGRITY_KEYS = new Set(["algorithm", "canonicalization", "digest"]);
const ATTESTATION_KEYS = new Set(["status", "reason"]);

/** Statement of what a matching local digest does and does not establish. */
export const LOCAL_DIGEST_SCOPE =
  "The digest is stored in the same file as the content, so it detects accidental changes but does not prevent deliberate tampering: anyone who can edit the file can recompute it. No issuer signature or server attestation is present.";

/**
 * Creates a local, unsigned receipt. Input is validated against the strict receipt schema: unknown fields and
 * non-string values where strings are required are rejected. The Gate verdict is recorded as supplied; this
 * function does not recompute it (use `finalizeLocalRun` in @notched/core for a Core-evaluated verdict).
 */
export function createLocalReceipt(input: LocalReceiptInput): LocalReceiptEnvelope {
  if (Object.hasOwn(input, "verification")) throw new Error("Caller-created receipts cannot declare Core-run verification results.");
  if (Array.isArray((input as { evidence?: unknown }).evidence) && ((input as { evidence: unknown[] }).evidence).some((item) => isPlainObject(item) && isPlainObject(item.provenance) && item.provenance.kind === "notched-observed")) {
    throw new Error("Caller-created receipts cannot claim notched-observed evidence.");
  }
  return createReceipt(input, input.outcome ? "1.2" : "1.1");
}

/** Internal Core-only construction path. Every observed result must be the original branded runner result. */
export function createObservedLocalReceipt(input: LocalReceiptInput, checkRuns: CheckRunResult[]): LocalReceiptEnvelope {
  for (const result of checkRuns) assertObservedCheckRun(result);
  const byRef = new Map(checkRuns.map((result) => [result.evidenceRef, result]));
  const evidence = input.evidence;
  const markedInput: LocalReceiptInput = {
    ...input,
    outcome: { kind: "gated" },
    verification: checkRuns.map((result) => ({ id: result.checkId, status: result.status, summary: checkSummary(result), evidenceRefs: [result.evidenceRef], required: true as const })),
    evidence: evidence.map((item) => {
      const observed = byRef.get(String(item.ref));
      return observed ? { ...item, provenance: {
        kind: "notched-observed", checkId: observed.checkId, argv: observed.argv, status: observed.status,
        ...(observed.exitCode !== undefined ? { exitCode: observed.exitCode } : {}),
        ...(observed.unknownReason ? { unknownReason: observed.unknownReason } : {}),
        durationMs: observed.durationMs, outputTruncated: observed.outputTruncated,
      } } : { ...item, provenance: { kind: "caller-reported" } };
    }),
  };
  return createReceipt(markedInput, "1.2");
}

function createReceipt(input: LocalReceiptInput, schemaVersion: "1.1" | "1.2"): LocalReceiptEnvelope {
  if (!isPlainObject(input)) throw new Error("Invalid receipt input: expected a JSON object.");
  if (Object.hasOwn(input, "schemaVersion")) throw new Error("Invalid receipt input: schemaVersion is set by Notched, not the caller.");
  if (isPlainObject(input.execution) && Object.hasOwn(input.execution, "mode")) {
    throw new Error("Invalid receipt input: execution.mode is set by Notched; local receipts are always 'local'.");
  }
  const { runId, execution, ...rest } = input;
  const candidate = {
    ...rest,
    schemaVersion,
    runId: runId ?? randomUUID(),
    execution: isPlainObject(execution) ? { mode: "local", ...execution } : execution,
    evidence: Array.isArray((rest as { evidence?: unknown }).evidence)
      ? ((rest as { evidence: Array<Record<string, unknown>> }).evidence).map((item) => ({ ...item, provenance: item.provenance ?? { kind: "caller-reported" } }))
      : (rest as { evidence?: unknown }).evidence,
  };
  const validation = validateReceiptContent(candidate);
  if (!validation.receipt) throw new Error(`Invalid receipt: ${validation.errors.join(" ")}`);
  const receipt = validation.receipt;
  const digest = createHash("sha256").update(canonicalizeJson(receipt), "utf8").digest("hex");
  return {
    receipt,
    integrity: { algorithm: "sha256", canonicalization: "RFC8785", digest: `sha256:${digest}` },
    attestation: { status: "none", reason: "local-receipt-not-server-attested" },
  };
}

function checkSummary(result: CheckRunResult): string {
  if (result.status === "PASS" && result.reusedFrom) return `Notched did not run check '${result.checkId}' again: it passed in run ${result.reusedFrom.run} on this identical working tree (${result.reusedFrom.tree}), and that PASS and its log are reused.`;
  return result.status === "PASS" ? `Notched ran check '${result.checkId}' successfully.` : result.status === "FAIL" ? `Notched ran check '${result.checkId}' and it exited ${result.exitCode}.` : `Notched could not establish the outcome of check '${result.checkId}': ${result.unknownReason}.`;
}

/**
 * Checks a local receipt envelope against the strict schema and recomputes its content digest. Any malformed input
 * returns `valid: false`; this function does not throw. `valid: true` establishes only that the content matches the
 * digest stored beside it (see LOCAL_DIGEST_SCOPE), not who created it or whether its findings are correct.
 */
export function verifyLocalReceipt(envelope: unknown): LocalReceiptVerification {
  try {
    if (!isPlainObject(envelope)) return invalid("Receipt envelope must be a JSON object.");
    const unknownKeys = Object.keys(envelope).filter((key) => !ENVELOPE_KEYS.has(key));
    if (unknownKeys.length > 0) return invalid(`Receipt envelope has unknown field(s): ${unknownKeys.join(", ")}.`);
    const { receipt, integrity, attestation } = envelope;
    if (!isPlainObject(receipt) || !isPlainObject(integrity) || !isPlainObject(attestation)) {
      return invalid("Receipt envelope requires receipt, integrity, and attestation objects.");
    }
    if (!(["1.0", "1.1", "1.2"].includes(String(receipt.schemaVersion)) && isPlainObject(receipt.execution) && receipt.execution.mode === "local")) {
      return invalid("Unsupported receipt schema or execution mode; this verifier handles local schema 1.0, 1.1, and 1.2 receipts only.");
    }
    if (
      Object.keys(integrity).some((key) => !INTEGRITY_KEYS.has(key)) ||
      integrity.algorithm !== "sha256" ||
      integrity.canonicalization !== "RFC8785"
    ) {
      return invalid("Unsupported receipt integrity declaration.");
    }
    if (
      Object.keys(attestation).some((key) => !ATTESTATION_KEYS.has(key)) ||
      attestation.status !== "none" ||
      attestation.reason !== "local-receipt-not-server-attested"
    ) {
      return invalid("This verifier only handles local unsigned receipts.");
    }
    const match = typeof integrity.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(integrity.digest) : null;
    if (!match) return invalid("Receipt integrity digest is malformed.");
    const validation = validateReceiptContent(receipt);
    if (!validation.receipt) return invalid(`Receipt content does not match the ${receipt.schemaVersion} schema: ${validation.errors.join(" ")}`);
    const actual = createHash("sha256").update(canonicalizeJson(receipt), "utf8").digest();
    const expected = Buffer.from(match[1]!, "hex");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      return invalid("Receipt content hash does not match the stored digest.");
    }
    return {
      valid: true,
      reason: `Receipt content matches its stored SHA-256 digest. ${LOCAL_DIGEST_SCOPE}`,
      evidenceProvenance: validation.receipt.evidence.map((item) => ({ ref: item.ref, kind: item.provenance?.kind ?? "caller-reported" })),
    };
  } catch (error) {
    return invalid(`Receipt is malformed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function invalid(reason: string): LocalReceiptVerification {
  return { valid: false, reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
