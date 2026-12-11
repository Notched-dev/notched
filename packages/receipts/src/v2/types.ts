import type { ExpectedGateFinding, ResultStatus } from "@notched/contracts";

export type Executor = "local" | "hosted" | "official-byok";

export interface ResultV2 {
  id: string;
  status: ResultStatus;
  summary: string;
  claim?: string;
  evidenceRefs: string[];
  required: boolean;
}

export type Billing = { kind: "own-key"; costUsd?: number } | { kind: "plan"; allowanceShare?: number } | { kind: "unknown" };

export interface ModelCallV2 {
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
  billing: Billing;
}

export type ProvenanceV2 =
  | { kind: "caller-reported" }
  | { kind: "notched-observed"; checkId: string; argv: string[]; status: ResultStatus; exitCode?: number; unknownReason?: string; durationMs: number; outputTruncated: boolean };

/** Receipt content, schema 2.x. See docs/receipt-format-2.md. */
export interface ReceiptV2 {
  schemaVersion: string;
  receiptId: string;
  run: { id: string; attempt: number; flowId?: string; previousReceipt?: string };
  producer: { kind: "notched-core" | "notched-hosted"; name: string; version: string };
  mode: Executor | "mixed";
  outcome: { kind: "gated" } | { kind: "not-checked"; reason: "no-change" | "no-checks" | "no-gate-step" | "session-ended" | "superseded" };
  time: { startedAt: string; completedAt: string };
  agent: { id: string; version?: string; adapter: { id: string; version: string }; runtimeVersion?: string };
  profile: { id: string; version: string; intensityId: string; packageHash: string; publisher?: string };
  taskContract?: { id: string; digest: string };
  steps: Array<{ id: string; parentId?: string; kind: string; executor: Executor; startedAt: string; completedAt: string; status: ResultStatus; calls?: ModelCallV2[] }>;
  requirements: ResultV2[];
  rules: ResultV2[];
  evaluators: Array<{ id: string; scope?: string; result: ResultV2 }>;
  verification: ResultV2[];
  evidence: Array<{ ref: string; sha256: string; mediaType?: string; keptUntil?: string; provenance: ProvenanceV2 }>;
  commitments?: Array<{ subject: string; scheme: "hmac-sha256"; value: string }>;
  gate: { expected: ExpectedGateFinding[]; verdict: ResultStatus; summary: string };
  limitations: Array<{ code: string; text: string }>;
  extensions?: Record<string, Record<string, unknown>>;
  critical?: string[];
}

export interface SignatureV2 {
  issuer: { kind: "notched" | "self-hosted" | "device" | "organization" | "other"; id: string };
  keyId: string;
  algorithm: "ed25519";
  signedAt: string;
  value: string;
}

export interface ReceiptEnvelopeV2 {
  format: "notched.receipt/2";
  receipt: ReceiptV2;
  integrity: { algorithm: "sha256"; canonicalization: "RFC8785"; digest: string };
  signatures: SignatureV2[];
  timestamps?: Array<{ kind: string; authority: string; token: string }>;
}
