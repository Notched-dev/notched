import { ENVELOPE_V2_SPEC, RECEIPT_V2_SPEC, RECEIPT_V2_VERSION, type Spec } from "./spec.js";

/**
 * The receipt 2 format as JSON Schema (draft 2020-12), generated from the same spec the validator uses. The schema is
 * the strict, writer's view of the current minor. It cannot express the rules between fields (validate.ts) or the
 * reader's forward-compatibility rules (docs/receipt-format-2.md#compatibility).
 */
export function receiptV2JsonSchema(): Record<string, unknown> {
  const envelope = toSchema(ENVELOPE_V2_SPEC) as { properties: Record<string, unknown> };
  envelope.properties.receipt = { $ref: "#/$defs/receipt" };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `urn:notched:receipt-schema:${RECEIPT_V2_VERSION}`,
    title: `Notched receipt envelope ${RECEIPT_V2_VERSION}`,
    $comment: "Generated from packages/receipts/src/v2/spec.ts by `pnpm notched receipt schema --out packages/receipts/schema/receipt-2.0.schema.json`. Do not edit by hand. Rules between fields and the reader's compatibility rules are in docs/receipt-format-2.md.",
    ...envelope,
    $defs: { receipt: toSchema(RECEIPT_V2_SPEC) },
  };
}

function toSchema(spec: Spec): Record<string, unknown> {
  const doc = spec.doc ? { description: spec.doc } : {};
  switch (spec.t) {
    case "string":
      return { type: "string", minLength: 1, ...(spec.oneOf ? { enum: [...spec.oneOf] } : {}), ...(spec.pattern ? { pattern: spec.pattern.source } : {}), ...(spec.dateTime ? { format: "date-time" } : {}), ...doc };
    case "integer":
    case "number":
      return { type: spec.t, ...(spec.minimum !== undefined ? { minimum: spec.minimum } : {}), ...doc };
    case "boolean":
      return { type: "boolean", ...doc };
    case "array":
      return { type: "array", items: toSchema(spec.items), ...doc };
    case "map":
      return { type: "object", propertyNames: { pattern: spec.keyPattern.source }, additionalProperties: { type: "object" }, ...doc };
    case "object":
      return objectSchema(spec.fields, doc);
    case "union":
      return {
        ...doc,
        oneOf: Object.entries(spec.variants).map(([tag, fields]) => {
          const schema = objectSchema(fields, {}) as { properties: Record<string, unknown> };
          schema.properties[spec.tag] = { const: tag };
          return schema;
        }),
      };
  }
}

function objectSchema(fields: Record<string, Spec>, doc: Record<string, unknown>): Record<string, unknown> {
  const required = Object.entries(fields).filter(([, spec]) => !spec.optional).map(([name]) => name);
  return {
    type: "object",
    properties: Object.fromEntries(Object.entries(fields).map(([name, spec]) => [name, toSchema(spec)])),
    ...(required.length > 0 ? { required } : {}),
    additionalProperties: false,
    ...doc,
  };
}
