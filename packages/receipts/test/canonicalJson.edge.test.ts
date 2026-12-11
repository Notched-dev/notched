import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalizeJson } from "@notched/contracts";

test("keys sort by UTF-16 code unit, as RFC 8785 requires, not by code point or locale", () => {
  // U+1F600 is stored as D83D DE00, which sorts before U+FFFF even though its code point is larger.
  assert.equal(canonicalizeJson({ "￿": 1, "\u{1F600}": 2 }), '{"\u{1F600}":2,"￿":1}');
  // Uppercase before lowercase; no locale folding of accents.
  assert.equal(canonicalizeJson({ b: 1, a: 2, B: 3, "é": 4, e: 5 }), '{"B":3,"a":2,"b":1,"e":5,"é":4}');
  // A key that is a prefix of another sorts first; the empty key sorts before everything.
  assert.equal(canonicalizeJson({ ab: 1, a: 2, "": 3 }), '{"":3,"a":2,"ab":1}');
});

test("integer-like keys sort as strings, not in the insertion order JavaScript gives them", () => {
  // JavaScript enumerates integer keys ascending first: 2, 10, then "a". Canonical order is "10", "2", "a".
  assert.equal(canonicalizeJson({ a: 0, 10: 1, 2: 2 }), '{"10":1,"2":2,"a":0}');
});

test("the same content gives the same text regardless of insertion order, at every depth", () => {
  const a = { outer: { y: [1, { q: 1, p: 2 }], x: null }, list: [] };
  const b = { list: [], outer: { x: null, y: [1, { p: 2, q: 1 }] } };
  assert.equal(canonicalizeJson(a), canonicalizeJson(b));
  assert.equal(canonicalizeJson(a), '{"list":[],"outer":{"x":null,"y":[1,{"p":2,"q":1}]}}');
});

test("array order is significant and preserved", () => {
  assert.notEqual(canonicalizeJson([1, 2]), canonicalizeJson([2, 1]));
});

test("numbers use the ECMAScript shortest form: -0 is 0, exponents as JavaScript prints them", () => {
  assert.equal(canonicalizeJson(-0), "0");
  assert.equal(canonicalizeJson([1e21, 1e-7, 0.1, 100, 1.5e300, Number.MAX_SAFE_INTEGER]), "[1e+21,1e-7,0.1,100,1.5e+300,9007199254740991]");
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => canonicalizeJson({ value }), /non-finite numbers/);
  }
});

test("strings escape only what JSON requires and keep other Unicode literal", () => {
  assert.equal(canonicalizeJson("a\"b\\c\n\t\u0001"), '"a\\"b\\\\c\\n\\t\\u0001"');
  assert.equal(canonicalizeJson("é\u{1F600} /"), '"é\u{1F600} /"');
});

test("unpaired surrogates are rejected in values and in keys, wherever they sit", () => {
  for (const bad of ["\ud800", "x\udc00", "\udc00\ud800", "ok\ud83d"]) {
    assert.throws(() => canonicalizeJson(bad), /unpaired surrogates/, JSON.stringify(bad));
    assert.throws(() => canonicalizeJson({ [bad]: 1 }), /unpaired surrogates/, JSON.stringify(bad));
    assert.throws(() => canonicalizeJson([{ deep: [bad] }]), /unpaired surrogates/, JSON.stringify(bad));
  }
  assert.equal(canonicalizeJson("😀"), '"\u{1F600}"');
});

test("values JSON cannot represent are rejected rather than silently dropped", () => {
  assert.throws(() => canonicalizeJson(undefined), /Unsupported canonical JSON value: undefined/);
  assert.throws(() => canonicalizeJson({ a: undefined }), /Unsupported canonical JSON value: undefined/);
  assert.throws(() => canonicalizeJson([() => 1]), /Unsupported canonical JSON value: function/);
  assert.throws(() => canonicalizeJson(1n), /Unsupported canonical JSON value: bigint/);
  assert.throws(() => canonicalizeJson(Symbol("s")), /Unsupported canonical JSON value: symbol/);
  assert.throws(() => canonicalizeJson({ [Symbol("s")]: 1 }), /symbol keys/);
  // eslint-disable-next-line no-sparse-arrays
  assert.throws(() => canonicalizeJson([1, , 3]), /sparse arrays/);
});

test("only plain objects are accepted; toJSON is never consulted", () => {
  assert.throws(() => canonicalizeJson(new Date(0)), /only plain objects/);
  assert.throws(() => canonicalizeJson(new Map()), /only plain objects/);
  assert.throws(() => canonicalizeJson({ toJSON: () => "x" }), /Unsupported canonical JSON value: function/);
  class Point { x = 1; }
  assert.throws(() => canonicalizeJson(new Point()), /only plain objects/);
  const bare = Object.create(null) as Record<string, unknown>;
  bare.z = 1;
  bare.a = 2;
  assert.equal(canonicalizeJson(bare), '{"a":2,"z":1}');
});

test("non-enumerable properties are ignored, as JSON.stringify ignores them", () => {
  const value = { shown: 1 };
  Object.defineProperty(value, "hidden", { value: 2, enumerable: false });
  assert.equal(canonicalizeJson(value), '{"shown":1}');
});

test("cycles are rejected, but the same object shared in two places is not a cycle", () => {
  const shared = { n: 1 };
  assert.equal(canonicalizeJson({ a: shared, b: [shared, shared] }), '{"a":{"n":1},"b":[{"n":1},{"n":1}]}');
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.throws(() => canonicalizeJson(loop), /cycles/);
  const list: unknown[] = [];
  list.push([list]);
  assert.throws(() => canonicalizeJson(list), /cycles/);
});

test("a failed canonicalization leaves no state behind for the next call", () => {
  const shared = { n: 1 };
  assert.throws(() => canonicalizeJson({ a: shared, b: Number.NaN }));
  assert.equal(canonicalizeJson({ a: shared, b: shared }), '{"a":{"n":1},"b":{"n":1}}');
});

test("output parses back to an equal value", () => {
  const value = { z: [true, false, null, 0, -1.25, "\u{1F600}"], a: { "": {}, nested: [[], [{}]] } };
  assert.deepEqual(JSON.parse(canonicalizeJson(value)), value);
});
