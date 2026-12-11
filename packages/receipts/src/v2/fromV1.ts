import { randomUUID } from "node:crypto";
import type { NotchedReceipt } from "../types.js";
import { createReceiptEnvelopeV2 } from "./envelope.js";
import { limitationCode } from "./limitations.js";
import { RECEIPT_V2_VERSION } from "./spec.js";
import type { ReceiptEnvelopeV2, ReceiptV2 } from "./types.js";

/** The version Notched reports as a receipt's producer. */
export const NOTCHED_PRODUCER_VERSION = "0.1.0";

export interface ReceiptV2Details {
  /** The run the receipt is about. Default: the 1.x content's runId without an "-attempt-N" suffix. */
  runId?: string;
  /** Default: N from an "-attempt-N" suffix, else 1. */
  attempt?: number;
  previousReceipt?: string;
  /**
   * Steps the 1.x shape cannot hold, such as Council, a review, or an evaluator with the model calls each made. They
   * follow the converted steps. `mode` is then worked out from every step's executor: one place, or `mixed`.
   */
  steps?: ReceiptV2["steps"];
  receiptId?: string;
  producerVersion?: string;
}

/**
 * Notched's 2.0 writer. Core still composes and validates a run's results in the 1.x content shape (its rules for
 * observed evidence, outcomes, and the Gate live there); this turns that validated content into receipt 2.0 content.
 * What the 1.x shape cannot say is stated, not invented: steps get kind "step" and the run's executor, a single model
 * becomes one call with billing "unknown". Each limitation sentence gets its code (limitations.ts); the sentences 2.0
 * says with a field are left out.
 */
export function receiptV2FromLocal(local: NotchedReceipt, details: ReceiptV2Details = {}): ReceiptV2 {
  const mode = local.execution.mode;
  // The 1.x shape records one place for the whole run; its own steps ran there.
  const steps: ReceiptV2["steps"] = local.steps.map((step) => ({ ...step, kind: "step", executor: mode }));
  if (local.execution.model && local.execution.provider) {
    steps.push({
      id: "agent-model",
      kind: "agent",
      executor: mode,
      startedAt: local.execution.startedAt,
      completedAt: local.execution.completedAt,
      status: "UNKNOWN",
      calls: [{ provider: local.execution.provider, model: local.execution.model, billing: { kind: "unknown" } }],
    });
  }
  steps.push(...(details.steps ?? []));
  const places = [...new Set(steps.map((step) => step.executor))];
  const runMode: ReceiptV2["mode"] = places.length === 0 ? mode : places.length === 1 ? places[0]! : "mixed";
  const suffix = /^(.*)-attempt-(\d+)$/.exec(local.runId);
  const limitations: ReceiptV2["limitations"] = [];
  for (const text of local.limitations) {
    const code = limitationCode(text);
    if (code !== null) limitations.push({ code, text });
  }
  return {
    schemaVersion: RECEIPT_V2_VERSION,
    receiptId: details.receiptId ?? randomUUID(),
    run: {
      id: details.runId ?? suffix?.[1] ?? local.runId,
      attempt: details.attempt ?? Number(suffix?.[2] ?? 1),
      ...(local.flowId ? { flowId: local.flowId } : {}),
      ...(details.previousReceipt ? { previousReceipt: details.previousReceipt } : {}),
    },
    producer: { kind: "notched-core", name: "notched", version: details.producerVersion ?? NOTCHED_PRODUCER_VERSION },
    mode: runMode,
    outcome: local.outcome ?? { kind: "gated" },
    time: { startedAt: local.execution.startedAt, completedAt: local.execution.completedAt },
    agent: {
      id: local.execution.agent.id,
      ...(local.execution.agent.version ? { version: local.execution.agent.version } : {}),
      adapter: local.execution.adapter,
      runtimeVersion: local.execution.runtimeVersion,
    },
    profile: { ...local.profile },
    steps,
    requirements: local.requirements,
    rules: local.rules,
    evaluators: local.evaluators,
    verification: local.verification ?? [],
    evidence: local.evidence.map((item) => ({ ...item, provenance: item.provenance ?? { kind: "caller-reported" } })),
    gate: local.gate,
    limitations,
  };
}

/** The 2.0 envelope for validated 1.x-shaped content: what Notched writes to disk. Unsigned. */
export function receiptEnvelopeV2FromLocal(local: NotchedReceipt, details: ReceiptV2Details = {}): ReceiptEnvelopeV2 {
  return createReceiptEnvelopeV2(receiptV2FromLocal(local, details));
}

/**
 * Converts a stored 1.x receipt into a new 2.0 receipt about the same run. The 1.x file stays the original record and
 * is named by its digest; unlike the writer, every old sentence is kept.
 */
export function receiptV2FromV1(old: NotchedReceipt, details: ReceiptV2Details & { oldDigest: string }): ReceiptV2 {
  const converted = receiptV2FromLocal(old, details);
  converted.limitations = [
    ...old.limitations.map((text) => ({ code: limitationCode(text) ?? "said-by-v1", text })),
    { code: "converted-from-v1", text: `Converted from receipt ${old.schemaVersion} with digest ${details.oldDigest}; that receipt is the original record.` },
  ];
  return converted;
}
