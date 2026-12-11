import type { NotchedReceipt } from "./types.js";

/**
 * Strict schema for receipt schema 1.0. Unknown fields are rejected at every level, required strings must be
 * non-empty strings, and enumerations are closed. `undefined` optional values are treated as absent so in-process
 * callers can pass optional properties; they never reach canonical JSON.
 */
type FieldSpec =
  | { kind: "string"; optional?: boolean; pattern?: RegExp; oneOf?: readonly string[]; check?: (value: string) => string | undefined }
  | { kind: "boolean"; optional?: boolean }
  | { kind: "number"; optional?: boolean }
  | { kind: "object"; optional?: boolean; fields: Record<string, FieldSpec> }
  | { kind: "array"; optional?: boolean; items: FieldSpec };

const SHA256 = /^sha256:[0-9a-f]{64}$/;
const STABLE_ID = /^[a-z][a-z0-9._-]*$/;
const PROFILE_VERSION = /^\d+\.\d+$/;
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const STATUSES = ["PASS", "FAIL", "UNKNOWN"] as const;
const NOT_CHECKED_REASONS = ["no-change", "no-checks", "no-gate-step", "session-ended", "superseded"] as const;

const text = (extra: Partial<Extract<FieldSpec, { kind: "string" }>> = {}): FieldSpec => ({ kind: "string", ...extra });
const optionalText: FieldSpec = text({ optional: true });
const timestamp: FieldSpec = text({
  check: (value) => (ISO_UTC.test(value) && Number.isFinite(Date.parse(value)) ? undefined : "must be an ISO 8601 UTC timestamp"),
});

const resultSpec: FieldSpec = {
  kind: "object",
  fields: {
    id: text(),
    status: text({ oneOf: STATUSES }),
    summary: text(),
    claim: optionalText,
    evidenceRefs: { kind: "array", items: text() },
    required: { kind: "boolean" },
  },
};

const evidenceBaseFields = { ref: text(), sha256: text({ pattern: SHA256 }), mediaType: optionalText };
const evidence11Spec: FieldSpec = { kind: "object", fields: {
  ...evidenceBaseFields,
  provenance: { kind: "object", fields: {
    kind: text({ oneOf: ["caller-reported", "notched-observed"] }),
    checkId: text({ optional: true, pattern: STABLE_ID }),
    argv: { kind: "array", optional: true, items: text() },
    status: text({ optional: true, oneOf: STATUSES }),
    exitCode: { kind: "number", optional: true },
    unknownReason: optionalText,
    durationMs: { kind: "number", optional: true },
    outputTruncated: { kind: "boolean", optional: true },
  } },
} };

const receiptSpec: FieldSpec = {
  kind: "object",
  fields: {
    schemaVersion: text({ oneOf: ["1.0", "1.1", "1.2"] }),
    outcome: { kind: "object", optional: true, fields: {
      kind: text({ oneOf: ["gated", "not-checked"] }),
      reason: text({ optional: true, oneOf: NOT_CHECKED_REASONS }),
    } },
    runId: text(),
    flowId: optionalText,
    execution: {
      kind: "object",
      fields: {
        mode: text({ oneOf: ["local", "hosted", "official-byok"] }),
        startedAt: timestamp,
        completedAt: timestamp,
        agent: { kind: "object", fields: { id: text(), version: optionalText } },
        adapter: { kind: "object", fields: { id: text(), version: text() } },
        runtimeVersion: text(),
        model: optionalText,
        provider: optionalText,
      },
    },
    profile: {
      kind: "object",
      fields: {
        id: text({ pattern: STABLE_ID }),
        version: text({ pattern: PROFILE_VERSION }),
        intensityId: text({ pattern: STABLE_ID }),
        packageHash: text({ pattern: SHA256 }),
      },
    },
    requirements: { kind: "array", items: resultSpec },
    rules: { kind: "array", items: resultSpec },
    evaluators: { kind: "array", items: { kind: "object", fields: { id: text(), scope: optionalText, result: resultSpec } } },
    evidence: { kind: "array", items: { kind: "object", fields: evidenceBaseFields } },
    verification: { kind: "array", optional: true, items: resultSpec },
    gate: {
      kind: "object",
      fields: {
        expected: {
          kind: "array",
          items: { kind: "object", fields: { id: text(), source: text({ oneOf: ["requirement", "rule", "evaluator", "verification"] }) } },
        },
        verdict: text({ oneOf: STATUSES }),
        summary: text(),
      },
    },
    limitations: { kind: "array", items: text() },
    steps: {
      kind: "array",
      items: {
        kind: "object",
        fields: { id: text(), parentId: optionalText, startedAt: timestamp, completedAt: timestamp, status: text({ oneOf: STATUSES }) },
      },
    },
  },
};

export interface ReceiptContentValidation {
  /** A normalized deep copy containing only schema fields; present only when `errors` is empty. */
  receipt?: NotchedReceipt;
  errors: string[];
}

/** Validates receipt content against the strict 1.0 schema and its cross-field consistency rules. */
export function validateReceiptContent(value: unknown): ReceiptContentValidation {
  const errors: string[] = [];
  const schemaVersion = isPlainObject(value) ? value.schemaVersion : undefined;
  const objectSpec = receiptSpec as Extract<FieldSpec, { kind: "object" }>;
  const spec: FieldSpec = { kind: "object", fields: { ...objectSpec.fields } };
  if (spec.kind === "object") {
    const provenanceSchema = schemaVersion === "1.1" || schemaVersion === "1.2";
    spec.fields.evidence = { kind: "array", items: provenanceSchema ? evidence11Spec : { kind: "object", fields: evidenceBaseFields } };
    if (!provenanceSchema) delete spec.fields.verification;
    if (schemaVersion !== "1.2") delete spec.fields.outcome;
  }
  const normalized = normalize(value, spec, "receipt", errors);
  if (errors.length > 0) return { errors };
  const receipt = normalized as NotchedReceipt;
  if (receipt.schemaVersion === "1.2") validateOutcome(receipt, errors);
  if (receipt.schemaVersion === "1.0") {
    receipt.evidence = receipt.evidence.map((item) => ({ ...item, provenance: { kind: "caller-reported" } }));
  } else {
    for (const [index, item] of receipt.evidence.entries()) {
      const provenance = item.provenance;
      if (!provenance) { errors.push(`receipt.evidence[${index}].provenance is required in schema 1.1.`); continue; }
      if (provenance.kind === "caller-reported" && Object.keys(provenance).length !== 1) errors.push(`receipt.evidence[${index}] caller-reported provenance has observed-only fields.`);
      if (provenance.kind === "notched-observed") {
        if (!provenance.checkId || !provenance.argv || provenance.argv.length === 0 || !provenance.status || typeof provenance.durationMs !== "number" || provenance.durationMs < 0 || typeof provenance.outputTruncated !== "boolean") errors.push(`receipt.evidence[${index}] has incomplete observed provenance.`);
        if (provenance.status === "UNKNOWN" ? !provenance.unknownReason || provenance.exitCode !== undefined : !Number.isInteger(provenance.exitCode) || provenance.unknownReason !== undefined) errors.push(`receipt.evidence[${index}] observed outcome fields do not match status.`);
      }
    }
    const checks = new Map((receipt.verification ?? []).map((x) => [x.id, x]));
    for (const [index, item] of receipt.evidence.entries()) {
      if (item.provenance?.kind !== "notched-observed") continue;
      const check = checks.get(item.provenance.checkId);
      if (!check) errors.push(`receipt.evidence[${index}] refers to missing verification result.`);
      else if (check.status !== item.provenance.status || !receipt.gate.expected.some((expected) => expected.source === "verification" && expected.id === check.id)) errors.push(`receipt.evidence[${index}] does not match its required verification finding.`);
    }
  }
  checkConsistency(receipt, errors);
  return errors.length > 0 ? { errors } : { receipt, errors };
}

function normalize(value: unknown, spec: FieldSpec, path: string, errors: string[]): unknown {
  switch (spec.kind) {
    case "string": {
      if (typeof value !== "string" || value.trim().length === 0) {
        errors.push(`${path} must be a non-empty string.`);
        return undefined;
      }
      if (spec.oneOf && !spec.oneOf.includes(value)) errors.push(`${path} must be one of ${spec.oneOf.join(", ")}.`);
      else if (spec.pattern && !spec.pattern.test(value)) errors.push(`${path} has an invalid format.`);
      else {
        const problem = spec.check?.(value);
        if (problem) errors.push(`${path} ${problem}.`);
      }
      return value;
    }
    case "boolean":
      if (typeof value !== "boolean") errors.push(`${path} must be a boolean.`);
      return value;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) errors.push(`${path} must be a finite number.`);
      return value;
    case "array": {
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array.`);
        return undefined;
      }
      return value.map((item, index) => normalize(item, spec.items, `${path}[${index}]`, errors));
    }
    case "object": {
      if (!isPlainObject(value)) {
        errors.push(`${path} must be an object.`);
        return undefined;
      }
      const copy: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(spec.fields, key)) errors.push(`${path}.${key} is not a permitted receipt field.`);
      }
      for (const [key, fieldSpec] of Object.entries(spec.fields)) {
        const fieldValue = value[key];
        if (fieldValue === undefined) {
          if (!fieldSpec.optional) errors.push(`${path}.${key} is required.`);
          continue;
        }
        copy[key] = normalize(fieldValue, fieldSpec, `${path}.${key}`, errors);
      }
      return copy;
    }
  }
}

/**
 * Schema 1.2 always says whether the run was checked. A not-checked run is never PASS: its Gate verdict must be
 * UNKNOWN, it carries no verification results, and every requirement/rule/evaluator result it lists is UNKNOWN.
 */
function validateOutcome(receipt: NotchedReceipt, errors: string[]): void {
  const outcome = receipt.outcome;
  if (!outcome) {
    errors.push("receipt.outcome is required in schema 1.2.");
    return;
  }
  if (outcome.kind === "gated") {
    if (Object.hasOwn(outcome, "reason")) errors.push("A gated outcome cannot carry a reason.");
    return;
  }
  if (outcome.reason === undefined) errors.push("A not-checked outcome requires a reason.");
  if (receipt.gate.verdict !== "UNKNOWN") errors.push("A not-checked receipt must have gate.verdict UNKNOWN, never PASS or FAIL.");
  if ((receipt.verification ?? []).length > 0) errors.push("A not-checked receipt cannot carry verification results.");
  if (receipt.gate.expected.some((expected) => expected.source === "verification")) errors.push("A not-checked receipt cannot expect verification findings.");
  const results = [
    ...receipt.requirements.map((result) => ({ kind: "Requirement", result })),
    ...receipt.rules.map((result) => ({ kind: "Rule", result })),
    ...receipt.evaluators.map((item) => ({ kind: "Evaluator", result: item.result })),
  ];
  for (const { kind, result } of results) {
    if (result.status !== "UNKNOWN") errors.push(`${kind} result '${result.id}' must be UNKNOWN on a not-checked receipt.`);
  }
}

function checkConsistency(receipt: NotchedReceipt, errors: string[]): void {  if (Date.parse(receipt.execution.completedAt) < Date.parse(receipt.execution.startedAt)) {
    errors.push("receipt.execution.completedAt cannot precede startedAt.");
  }

  const evidenceRefs = new Set<string>();
  for (const evidence of receipt.evidence) {
    if (evidenceRefs.has(evidence.ref)) errors.push(`Evidence reference '${evidence.ref}' is duplicated.`);
    evidenceRefs.add(evidence.ref);
  }

  const results = [
    ...receipt.requirements.map((result) => ({ kind: "Requirement", result })),
    ...receipt.rules.map((result) => ({ kind: "Rule", result })),
    ...receipt.evaluators.map((item) => ({ kind: "Evaluator", result: item.result })),
  ];
  for (const { kind, result } of results) {
    for (const ref of result.evidenceRefs) {
      if (!evidenceRefs.has(ref)) errors.push(`${kind} result '${result.id}' references missing evidence '${ref}'.`);
    }
  }
  const verificationIds = new Set<string>();
  for (const result of receipt.verification ?? []) {
    if (!result.required) errors.push(`Verification result '${result.id}' cannot be optional.`);
    if (verificationIds.has(result.id)) errors.push(`Verification result '${result.id}' is duplicated.`);
    verificationIds.add(result.id);
    for (const ref of result.evidenceRefs) if (!evidenceRefs.has(ref)) errors.push(`Verification result '${result.id}' references missing evidence '${ref}'.`);
  }
  for (const result of receipt.requirements) {
    if (!result.required) errors.push(`Requirement result '${result.id}' cannot be optional.`);
  }
  for (const result of receipt.rules) {
    if (!result.required) errors.push(`Rule result '${result.id}' cannot be optional.`);
  }
  for (const evaluator of receipt.evaluators) {
    if (evaluator.result.id !== evaluator.id) errors.push(`Evaluator '${evaluator.id}' carries a result for '${evaluator.result.id}'.`);
  }

  const gateKeys = new Set<string>();
  for (const expected of receipt.gate.expected) {
    const key = `${expected.source}:${expected.id}`;
    if (gateKeys.has(key)) errors.push(`Gate expectation '${key}' is duplicated.`);
    gateKeys.add(key);
  }

  const parents = new Map<string, string | undefined>();
  for (const step of receipt.steps) {
    if (parents.has(step.id)) errors.push(`Step id '${step.id}' is duplicated.`);
    parents.set(step.id, step.parentId);
    if (Date.parse(step.completedAt) < Date.parse(step.startedAt)) errors.push(`Step '${step.id}' completedAt cannot precede startedAt.`);
  }
  for (const step of receipt.steps) {
    if (step.parentId !== undefined && !parents.has(step.parentId)) {
      errors.push(`Step '${step.id}' refers to missing parent '${step.parentId}'.`);
      continue;
    }
    const seen = new Set<string>([step.id]);
    for (let parent = step.parentId; parent !== undefined; parent = parents.get(parent)) {
      if (seen.has(parent)) {
        errors.push(`Step '${step.id}' is part of a parent cycle.`);
        break;
      }
      seen.add(parent);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
