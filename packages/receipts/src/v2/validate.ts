import { EXECUTORS, RECEIPT_V2_MINOR, RECEIPT_V2_SPEC, type Spec } from "./spec.js";
import type { ReceiptV2 } from "./types.js";

/**
 * Checks a value against a spec. Strict mode rejects every field and enumeration value the spec does not name. Lenient
 * mode (for a receipt from a newer 2.x minor than this code knows) records them in `notUnderstood` instead, except
 * values of `stable` enumerations (PASS, FAIL, UNKNOWN), which never gain members.
 */
export interface SpecCheck {
  errors: string[];
  notUnderstood: string[];
}

export function checkSpec(value: unknown, spec: Spec, path: string, lenient: boolean, out: SpecCheck): void {
  const unknown = (what: string) => (lenient ? out.notUnderstood.push(what) : out.errors.push(`${what} is not part of this receipt format.`));
  switch (spec.t) {
    case "string": {
      if (typeof value !== "string" || value.trim() === "") return void out.errors.push(`${path} must be a non-empty string.`);
      if (spec.oneOf && !spec.oneOf.includes(value)) {
        if (lenient && !spec.stable) out.notUnderstood.push(`${path} = "${value}"`);
        else out.errors.push(`${path} must be one of ${spec.oneOf.join(", ")}.`);
      } else if (spec.pattern && !spec.pattern.test(value)) out.errors.push(`${path} has an invalid format.`);
      else if (spec.dateTime && !(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value)))) out.errors.push(`${path} must be an ISO 8601 UTC timestamp.`);
      return;
    }
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value) || (spec.t === "integer" && !Number.isInteger(value))) return void out.errors.push(`${path} must be ${spec.t === "integer" ? "a whole number" : "a finite number"}.`);
      if (spec.minimum !== undefined && value < spec.minimum) out.errors.push(`${path} must be at least ${spec.minimum}.`);
      return;
    }
    case "boolean":
      if (typeof value !== "boolean") out.errors.push(`${path} must be a boolean.`);
      return;
    case "array":
      if (!Array.isArray(value)) return void out.errors.push(`${path} must be an array.`);
      value.forEach((item, index) => checkSpec(item, spec.items, `${path}[${index}]`, lenient, out));
      return;
    case "map":
      if (!isPlainObject(value)) return void out.errors.push(`${path} must be an object.`);
      for (const [key, item] of Object.entries(value)) {
        if (!spec.keyPattern.test(key)) out.errors.push(`${path} name '${key}' must be a dotted name such as notched.research.`);
        if (!isPlainObject(item)) out.errors.push(`${path}.${key} must be an object.`);
      }
      return;
    case "object":
      return checkFields(value, spec.fields, path, lenient, out, unknown);
    case "union": {
      if (!isPlainObject(value)) return void out.errors.push(`${path} must be an object.`);
      const tag = value[spec.tag];
      const fields = typeof tag === "string" ? spec.variants[tag] : undefined;
      if (!fields) {
        if (lenient && typeof tag === "string" && tag.trim() !== "") return void out.notUnderstood.push(`${path}.${spec.tag} = "${tag}"`);
        return void out.errors.push(`${path}.${spec.tag} must be one of ${Object.keys(spec.variants).join(", ")}.`);
      }
      return checkFields(value, fields, path, lenient, out, unknown);
    }
  }
}

function checkFields(value: unknown, fields: Record<string, Spec>, path: string, lenient: boolean, out: SpecCheck, unknown: (what: string) => void): void {
  if (!isPlainObject(value)) return void out.errors.push(`${path} must be an object.`);
  for (const key of Object.keys(value)) if (!Object.hasOwn(fields, key)) unknown(`${path}.${key}`);
  for (const [key, spec] of Object.entries(fields)) {
    if (value[key] === undefined) {
      if (!spec.optional) out.errors.push(`${path}.${key} is required.`);
      continue;
    }
    checkSpec(value[key], spec, `${path}.${key}`, lenient, out);
  }
}

export interface ReceiptV2Validation {
  /** True when the content follows the format as far as this code understands it. */
  ok: boolean;
  errors: string[];
  /** Fields, values, and critical extensions from a newer minor (or another owner) that this code does not understand. */
  notUnderstood: string[];
  /** A critical extension this code does not understand: the receipt cannot be interpreted here. */
  criticalNotUnderstood: string[];
  /** The receipt's minor version is newer than this code's. */
  newerMinor: boolean;
}

/**
 * Validates receipt 2.x content: the field set from the spec, then the rules between fields. Extensions this code
 * understands can be passed in `knownExtensions`; it understands none today.
 */
export function validateReceiptV2(value: unknown, knownExtensions: readonly string[] = []): ReceiptV2Validation {
  const out: SpecCheck = { errors: [], notUnderstood: [] };
  const version = isPlainObject(value) && typeof value.schemaVersion === "string" ? /^2\.(\d+)$/.exec(value.schemaVersion) : null;
  if (!version) return { ok: false, errors: ["receipt.schemaVersion must be 2.<minor>."], notUnderstood: [], criticalNotUnderstood: [], newerMinor: false };
  const newerMinor = Number(version[1]) > RECEIPT_V2_MINOR;
  checkSpec(value, RECEIPT_V2_SPEC, "receipt", newerMinor, out);
  const criticalNotUnderstood: string[] = [];
  if (out.errors.length === 0) {
    const receipt = value as unknown as ReceiptV2;
    checkRelations(receipt, out.errors);
    for (const name of Object.keys(receipt.extensions ?? {})) if (!knownExtensions.includes(name)) out.notUnderstood.push(`receipt.extensions.${name}`);
    for (const name of receipt.critical ?? []) {
      if (!Object.hasOwn(receipt.extensions ?? {}, name)) out.errors.push(`Critical extension '${name}' is not in receipt.extensions.`);
      else if (!knownExtensions.includes(name)) criticalNotUnderstood.push(name);
    }
  }
  return { ok: out.errors.length === 0, errors: out.errors, notUnderstood: out.notUnderstood, criticalNotUnderstood, newerMinor };
}

function checkRelations(receipt: ReceiptV2, errors: string[]): void {
  const before = (a: string, b: string) => Date.parse(a) <= Date.parse(b);
  if (!before(receipt.time.startedAt, receipt.time.completedAt)) errors.push("receipt.time.completedAt cannot precede startedAt.");

  // Mode summarises the steps' executors, so a reader can trust it without walking the steps.
  // A newer minor may name an executor this code does not know: it still counts as a place for "mixed".
  const places = new Set(receipt.steps.map((step) => step.executor));
  const executors = new Set([...places].filter((item) => (EXECUTORS as readonly string[]).includes(item)));
  const knownMode = receipt.mode === "mixed" || (EXECUTORS as readonly string[]).includes(receipt.mode);
  if (knownMode && receipt.mode === "mixed" && places.size < 2) errors.push("receipt.mode is mixed, but the steps ran in fewer than two places.");
  if (knownMode && receipt.mode !== "mixed" && [...executors].some((item) => item !== receipt.mode)) errors.push(`receipt.mode is ${receipt.mode}, but a step ran elsewhere; use mixed.`);

  const refs = new Set<string>();
  for (const item of receipt.evidence) {
    if (refs.has(item.ref)) errors.push(`Evidence reference '${item.ref}' is duplicated.`);
    refs.add(item.ref);
  }
  const results = [
    ...receipt.requirements.map((result) => ({ kind: "Requirement", result })),
    ...receipt.rules.map((result) => ({ kind: "Rule", result })),
    ...receipt.evaluators.map((item) => ({ kind: "Evaluator", result: item.result })),
    ...receipt.verification.map((result) => ({ kind: "Verification", result })),
  ];
  for (const { kind, result } of results) for (const ref of result.evidenceRefs) if (!refs.has(ref)) errors.push(`${kind} result '${result.id}' references missing evidence '${ref}'.`);
  for (const evaluator of receipt.evaluators) if (evaluator.result.id !== evaluator.id) errors.push(`Evaluator '${evaluator.id}' carries a result for '${evaluator.result.id}'.`);
  for (const result of [...receipt.requirements, ...receipt.rules, ...receipt.verification]) if (!result.required) errors.push(`Result '${result.id}' cannot be optional here.`);

  const verification = new Map(receipt.verification.map((item) => [item.id, item]));
  if (verification.size !== receipt.verification.length) errors.push("Verification result ids must be unique.");
  receipt.evidence.forEach((item, index) => {
    const provenance = item.provenance;
    if (provenance.kind !== "notched-observed") return;
    if (provenance.argv.length === 0) errors.push(`receipt.evidence[${index}] observed provenance needs the command it ran.`);
    if (provenance.status === "UNKNOWN" ? !provenance.unknownReason || provenance.exitCode !== undefined : provenance.exitCode === undefined || provenance.unknownReason !== undefined) errors.push(`receipt.evidence[${index}] observed outcome fields do not match its status.`);
    const check = verification.get(provenance.checkId);
    if (!check || check.status !== provenance.status || !receipt.gate.expected.some((expected) => expected.source === "verification" && expected.id === check.id)) errors.push(`receipt.evidence[${index}] does not match a required verification finding.`);
  });

  const gateKeys = new Set<string>();
  for (const expected of receipt.gate.expected) {
    const key = `${expected.source}:${expected.id}`;
    if (gateKeys.has(key)) errors.push(`Gate expectation '${key}' is duplicated.`);
    gateKeys.add(key);
  }

  if (receipt.outcome.kind === "not-checked") {
    if (receipt.gate.verdict !== "UNKNOWN") errors.push("A not-checked receipt must have gate.verdict UNKNOWN, never PASS or FAIL.");
    if (receipt.verification.length > 0 || receipt.gate.expected.some((expected) => expected.source === "verification")) errors.push("A not-checked receipt cannot carry verification.");
    for (const { kind, result } of results) if (result.status !== "UNKNOWN") errors.push(`${kind} result '${result.id}' must be UNKNOWN on a not-checked receipt.`);
  }

  const parents = new Map<string, string | undefined>();
  for (const step of receipt.steps) {
    if (parents.has(step.id)) errors.push(`Step id '${step.id}' is duplicated.`);
    parents.set(step.id, step.parentId);
    if (!before(step.startedAt, step.completedAt)) errors.push(`Step '${step.id}' completedAt cannot precede startedAt.`);
  }
  for (const step of receipt.steps) {
    if (step.parentId !== undefined && !parents.has(step.parentId)) { errors.push(`Step '${step.id}' refers to missing parent '${step.parentId}'.`); continue; }
    const seen = new Set([step.id]);
    for (let parent = step.parentId; parent !== undefined; parent = parents.get(parent)) {
      if (seen.has(parent)) { errors.push(`Step '${step.id}' is part of a parent cycle.`); break; }
      seen.add(parent);
    }
  }
  const subjects = new Set<string>();
  for (const item of receipt.commitments ?? []) {
    if (subjects.has(item.subject)) errors.push(`Commitment subject '${item.subject}' is duplicated.`);
    subjects.add(item.subject);
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
