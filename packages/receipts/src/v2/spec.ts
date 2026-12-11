/**
 * Receipt format 2: the field set, written once as data. The validator (validate.ts) and the published JSON Schema
 * (jsonSchema.ts, checked in as schema/receipt-2.schema.json) are both generated from it, so they cannot drift.
 * docs/receipt-format-2.md explains each part and the compatibility rules.
 */
export type Spec =
  | { t: "string"; optional?: boolean; pattern?: RegExp; oneOf?: readonly string[]; dateTime?: boolean; stable?: boolean; doc?: string }
  | { t: "integer"; optional?: boolean; minimum?: number; doc?: string }
  | { t: "number"; optional?: boolean; minimum?: number; doc?: string }
  | { t: "boolean"; optional?: boolean; doc?: string }
  | { t: "object"; optional?: boolean; fields: Record<string, Spec>; doc?: string }
  | { t: "array"; optional?: boolean; items: Spec; doc?: string }
  /** One of several object shapes, chosen by the value of `tag`. */
  | { t: "union"; optional?: boolean; tag: string; variants: Record<string, Record<string, Spec>>; doc?: string }
  /** Named JSON objects whose content this format does not define (extensions). */
  | { t: "map"; optional?: boolean; keyPattern: RegExp; doc?: string };

export const RECEIPT_FORMAT = "notched.receipt/2";
export const SIGNATURE_STATEMENT_TYPE = "notched.receipt-signature/1";
/** The newest 2.x this code understands. A newer 2.x is read with the forward-compatibility rules. */
export const RECEIPT_V2_MINOR = 0;
export const RECEIPT_V2_VERSION = `2.${RECEIPT_V2_MINOR}`;

export const SHA256 = /^sha256:[0-9a-f]{64}$/;
export const STABLE_ID = /^[a-z][a-z0-9._-]*$/;
export const EXTENSION_NAME = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;
const PROFILE_VERSION = /^\d+\.\d+$/;
const SCHEMA_VERSION = /^2\.\d+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** PASS, FAIL, and UNKNOWN keep their meaning in every version; no reader may treat a new value as one of them. */
export const STATUSES = ["PASS", "FAIL", "UNKNOWN"] as const;
// `official-byok` is reserved: Official BYOK was dropped on 2026-12-05 and nothing writes it, but 2.0 readers accept it.
export const EXECUTORS = ["local", "hosted", "official-byok"] as const;
export const NOT_CHECKED_REASONS = ["no-change", "no-checks", "no-gate-step", "session-ended", "superseded"] as const;

const text = (doc?: string, extra: Partial<Extract<Spec, { t: "string" }>> = {}): Spec => ({ t: "string", ...(doc ? { doc } : {}), ...extra });
const optional = (spec: Spec): Spec => ({ ...spec, optional: true });
const time = (doc: string): Spec => ({ t: "string", dateTime: true, doc });
const status: Spec = { t: "string", oneOf: STATUSES, stable: true, doc: "PASS, FAIL, or UNKNOWN. UNKNOWN is never success." };

const result: Spec = {
  t: "object",
  fields: {
    id: text(),
    status,
    summary: text("What was found, in words free of secrets and source."),
    claim: optional(text()),
    evidenceRefs: { t: "array", items: text() },
    required: { t: "boolean" },
  },
};

const call: Spec = {
  t: "object",
  doc: "One model call a step made. Cost appears only where the user pays the provider directly.",
  fields: {
    provider: text(),
    model: text(),
    inputTokens: { t: "integer", optional: true, minimum: 0 },
    outputTokens: { t: "integer", optional: true, minimum: 0 },
    durationMs: { t: "integer", optional: true, minimum: 0 },
    billing: {
      t: "union",
      tag: "kind",
      variants: {
        "own-key": { kind: text(), costUsd: { t: "number", optional: true, minimum: 0 } },
        plan: { kind: text(), allowanceShare: { t: "number", optional: true, minimum: 0, doc: "Share of the plan's allowance this call used, 0 to 1." } },
        unknown: { kind: text() },
      },
    },
  },
};

export const RECEIPT_V2_SPEC: Extract<Spec, { t: "object" }> = {
  t: "object",
  doc: "A Notched execution receipt, schema 2.x. Never holds credentials, Profile prompt text, or source.",
  fields: {
    schemaVersion: text("2.<minor>. Readers of an older minor follow docs/receipt-format-2.md#compatibility.", { pattern: SCHEMA_VERSION }),
    receiptId: text("Unique per receipt (one per stop attempt).", { pattern: UUID }),
    run: {
      t: "object",
      fields: {
        id: text("The run this receipt is about."),
        attempt: { t: "integer", minimum: 1 },
        flowId: optional(text("Links the runs of one session or task.")),
        previousReceipt: optional(text("Content digest of this run's previous attempt receipt.", { pattern: SHA256 })),
      },
    },
    producer: {
      t: "object",
      doc: "The software that composed the receipt. Who vouches for it is said only by signatures.",
      fields: { kind: text(undefined, { oneOf: ["notched-core", "notched-hosted"] }), name: text(), version: text() },
    },
    mode: text("Where the run's steps executed: one place, or mixed.", { oneOf: [...EXECUTORS, "mixed"] }),
    outcome: {
      t: "union",
      tag: "kind",
      variants: {
        gated: { kind: text() },
        "not-checked": { kind: text(), reason: text(undefined, { oneOf: NOT_CHECKED_REASONS }) },
      },
    },
    time: { t: "object", fields: { startedAt: time("Reported by the producer. Proven only by a timestamp."), completedAt: time("Reported by the producer.") } },
    agent: {
      t: "object",
      fields: {
        id: text(),
        version: optional(text()),
        adapter: { t: "object", fields: { id: text(), version: text() } },
        runtimeVersion: optional(text()),
      },
    },
    profile: {
      t: "object",
      fields: {
        id: text(undefined, { pattern: STABLE_ID }),
        version: text("Exact MAJOR.MINOR.", { pattern: PROFILE_VERSION }),
        intensityId: text(undefined, { pattern: STABLE_ID }),
        packageHash: text("SHA-256 of the canonical package. Names the content; does not prove the publisher.", { pattern: SHA256 }),
        publisher: optional(text("Who the producer believes published it. Proven only by a publisher proof, outside the receipt.")),
      },
    },
    taskContract: optional({ t: "object", fields: { id: text(), digest: text(undefined, { pattern: SHA256 }) } }),
    steps: {
      t: "array",
      items: {
        t: "object",
        fields: {
          id: text(),
          parentId: optional(text()),
          kind: text("What the step was (council, guard, checks, evaluator, claims-review, ...).", { pattern: STABLE_ID }),
          executor: text(undefined, { oneOf: EXECUTORS }),
          startedAt: time("Reported."),
          completedAt: time("Reported."),
          status,
          calls: optional({ t: "array", items: call }),
        },
      },
    },
    requirements: { t: "array", items: result },
    rules: { t: "array", items: result },
    evaluators: { t: "array", items: { t: "object", fields: { id: text(), scope: optional(text()), result } } },
    verification: { t: "array", items: result },
    evidence: {
      t: "array",
      items: {
        t: "object",
        fields: {
          ref: text("Where the producer kept it. The hash, not the ref, identifies the content."),
          sha256: text(undefined, { pattern: SHA256 }),
          mediaType: optional(text()),
          keptUntil: optional(time("When the producer will delete it. After that only the hash remains.")),
          provenance: {
            t: "union",
            tag: "kind",
            variants: {
              "caller-reported": { kind: text() },
              "notched-observed": {
                kind: text(),
                checkId: text(undefined, { pattern: STABLE_ID }),
                argv: { t: "array", items: text() },
                status,
                exitCode: { t: "integer", optional: true },
                unknownReason: optional(text()),
                durationMs: { t: "integer", minimum: 0 },
                outputTruncated: { t: "boolean" },
              },
            },
          },
        },
      },
    },
    commitments: optional({
      t: "array",
      doc: "Salted commitments to content the receipt must not hold (the prompt). The salt stays with the producer, so the receipt can be shared without the content being guessable, and opened later by revealing salt and content.",
      items: { t: "object", fields: { subject: text(undefined, { pattern: STABLE_ID }), scheme: text(undefined, { oneOf: ["hmac-sha256"] }), value: text(undefined, { pattern: SHA256 }) } },
    }),
    gate: {
      t: "object",
      fields: {
        expected: { t: "array", items: { t: "object", fields: { id: text(), source: text(undefined, { oneOf: ["requirement", "rule", "evaluator", "verification"] }) } } },
        verdict: status,
        summary: text(),
      },
    },
    limitations: {
      t: "array",
      doc: "What this receipt does not establish. Codes are stable; text is for people.",
      items: { t: "object", fields: { code: text(undefined, { pattern: STABLE_ID }), text: text() } },
    },
    extensions: optional({ t: "map", keyPattern: EXTENSION_NAME, doc: "Named additions (dotted names, e.g. notched.research). Content is defined by each extension's owner." }),
    critical: optional({ t: "array", items: text(undefined, { pattern: EXTENSION_NAME }), doc: "Extensions a reader must understand to interpret this receipt." }),
  },
};

export const SIGNATURE_SPEC: Extract<Spec, { t: "object" }> = {
  t: "object",
  doc: "A detached signature over a signature statement (see statement.ts), which names the receipt's content digest.",
  fields: {
    issuer: { t: "object", fields: { kind: text(undefined, { oneOf: ["notched", "self-hosted", "device", "organization", "other"] }), id: text() } },
    keyId: text(),
    algorithm: text(undefined, { oneOf: ["ed25519"] }),
    signedAt: time("The issuer's claim of when it signed, covered by the signature. Proven only by a timestamp."),
    value: text("base64 of the signature bytes."),
  },
};

export const ENVELOPE_V2_SPEC: Extract<Spec, { t: "object" }> = {
  t: "object",
  fields: {
    format: text(undefined, { oneOf: [RECEIPT_FORMAT] }),
    receipt: { t: "object", fields: {}, doc: "Checked against the receipt schema separately." },
    integrity: { t: "object", fields: { algorithm: text(undefined, { oneOf: ["sha256"] }), canonicalization: text(undefined, { oneOf: ["RFC8785"] }), digest: text(undefined, { pattern: SHA256 }) } },
    signatures: { t: "array", items: SIGNATURE_SPEC },
    timestamps: optional({
      t: "array",
      doc: "Reserved: third-party proof of time (for example RFC 3161 tokens) over the content digest. Not produced yet.",
      items: { t: "object", fields: { kind: text(undefined, { pattern: STABLE_ID }), authority: text(), token: text() } },
    }),
  },
};
