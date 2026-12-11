import type { ExecutionMode, ExpectedGateFinding, GateVerdict, ResultStatus } from "@notched/contracts";

export type { ExecutionMode, ExpectedGateFinding, GateVerdict, ResultStatus } from "@notched/contracts";

export interface NotchedResult {
  id: string;
  status: ResultStatus;
  summary: string;
  claim?: string;
  evidenceRefs: string[];
  required: boolean;
}

export type NotCheckedReason =
  | "no-change"
  | "no-checks"
  | "no-gate-step"
  | "session-ended"
  | "superseded";

/** Why a run was or was not checked. Schema 1.2 requires this on every receipt. */
export type ReceiptOutcome =
  | { kind: "gated" }
  | { kind: "not-checked"; reason: NotCheckedReason };

export interface NotchedReceipt {
  schemaVersion: "1.0" | "1.1" | "1.2";
  /** Required from schema 1.2; absent from 1.0 and 1.1. */
  outcome?: ReceiptOutcome;
  runId: string;
  flowId?: string;
  execution: {
    mode: ExecutionMode;
    startedAt: string;
    completedAt: string;
    agent: { id: string; version?: string };
    adapter: { id: string; version: string };
    runtimeVersion: string;
    model?: string;
    provider?: string;
  };
  profile: {
    id: string;
    version: string;
    intensityId: string;
    packageHash: string;
  };
  requirements: NotchedResult[];
  rules: NotchedResult[];
  evaluators: Array<{ id: string; scope?: string; result: NotchedResult }>;
  evidence: Array<{ ref: string; sha256: string; mediaType?: string; provenance?:
    | { kind: "caller-reported" }
    | { kind: "notched-observed"; checkId: string; argv: string[]; status: ResultStatus; exitCode?: number; unknownReason?: string; durationMs: number; outputTruncated: boolean } }>;
  verification?: Array<{ id: string; status: ResultStatus; summary: string; evidenceRefs: string[]; required: true }>;
  gate: { expected: ExpectedGateFinding[]; verdict: GateVerdict; summary: string };
  limitations: string[];
  steps: Array<{ id: string; parentId?: string; startedAt: string; completedAt: string; status: ResultStatus }>;
}

export interface LocalReceiptEnvelope {
  receipt: NotchedReceipt;
  integrity: { algorithm: "sha256"; canonicalization: "RFC8785"; digest: string };
  attestation: { status: "none"; reason: "local-receipt-not-server-attested" };
}
