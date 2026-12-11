import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { canonicalizeJson } from "@notched/contracts";
import { APPENDIX_B_NON_JSON_BITS, APPENDIX_B_NUMBERS, ES6_EXPECTED_SHA256_1000, ES6_LINE_COUNT_1000, OFFICIAL_VECTORS, es6Sequence, f64FromBits, normalizeHex } from "./vectors/rfc8785.js";

// Receipts and Profile package hashes are SHA-256 over RFC 8785 canonical JSON. These are the RFC authors' conformance
// vectors (vendored by mstamp), so Notched's own canonicalizer is checked against the standard, not just against itself.

test("RFC 8785: every official vector canonicalizes to the exact upstream bytes", () => {
  for (const vector of OFFICIAL_VECTORS) {
    const bytes = Buffer.from(canonicalizeJson(JSON.parse(vector.inputJson)), "utf8").toString("hex");
    assert.equal(bytes, normalizeHex(vector.expectedHex), vector.name);
  }
});

test("RFC 8785 Appendix B: number serialization samples, and NaN/Infinity refused", () => {
  for (const row of APPENDIX_B_NUMBERS) assert.equal(canonicalizeJson(f64FromBits(row.bits)), row.expected, `${row.bits} ${row.comment}`);
  for (const row of APPENDIX_B_NON_JSON_BITS) assert.throws(() => canonicalizeJson(f64FromBits(row.bits)), row.comment);
});

test("RFC 8785: the first 1000 lines of the ES6 number corpus match the upstream SHA-256", () => {
  const file = es6Sequence(ES6_LINE_COUNT_1000).map(({ hex, value }) => `${hex},${canonicalizeJson(value)}\n`).join("");
  assert.equal(createHash("sha256").update(file, "utf8").digest("hex"), ES6_EXPECTED_SHA256_1000);
});

test("values with no JSON form are refused, never silently rewritten", () => {
  assert.throws(() => canonicalizeJson({ a: undefined }));
  assert.throws(() => canonicalizeJson(new Date(0)));
  assert.throws(() => canonicalizeJson(new Map()));
  assert.throws(() => canonicalizeJson("\uD800"));
  assert.throws(() => canonicalizeJson(10n));
});
