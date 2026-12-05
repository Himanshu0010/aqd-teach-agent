import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, digestOf, sha256Hex } from "../lib/platform/digest";

test("canonicalJson sorts keys at every depth and keeps array order", () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [3, 1, 2], c: null } }), '{"a":{"c":null,"d":[3,1,2]},"b":1}');
  assert.equal(canonicalJson([{ z: 1, y: 2 }, "x"]), '[{"y":2,"z":1},"x"]');
});

test("canonicalJson is independent of key insertion order", () => {
  const first: Record<string, number> = {};
  first.alpha = 1;
  first.beta = 2;
  const second: Record<string, number> = {};
  second.beta = 2;
  second.alpha = 1;
  assert.equal(canonicalJson(first), canonicalJson(second));
});

test("canonicalJson sorts keys by UTF-16 code unit, not locale", () => {
  assert.equal(canonicalJson({ b: 1, B: 2, "é": 3, a: 4 }), '{"B":2,"a":4,"b":1,"é":3}');
});

test("canonicalJson omits undefined properties and treats them like absent ones", () => {
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(canonicalJson({ a: 1, b: undefined }), canonicalJson({ a: 1 }));
});

test("canonicalJson serializes primitives and escapes strings as JSON", () => {
  assert.equal(canonicalJson(null), "null");
  assert.equal(canonicalJson(true), "true");
  assert.equal(canonicalJson(-0), "0");
  assert.equal(canonicalJson(1.5e300), "1.5e+300");
  assert.equal(canonicalJson('quote " slash \\ newline \n tab \t'), '"quote \\" slash \\\\ newline \\n tab \\t"');
  assert.equal(canonicalJson("  😀"), JSON.stringify("  😀"));
  assert.equal(canonicalJson({ 'key"with\nodd': 1 }), '{"key\\"with\\nodd":1}');
});

test("canonicalJson serializes dates as ISO strings and accepts null-prototype objects", () => {
  assert.equal(canonicalJson({ at: new Date("2026-01-02T03:04:05.678Z") }), '{"at":"2026-01-02T03:04:05.678Z"}');
  assert.equal(canonicalJson(Object.assign(Object.create(null), { b: 1, a: 2 })), '{"a":2,"b":1}');
});

test("canonicalJson rejects values that are not plain JSON data and names where", () => {
  assert.throws(() => canonicalJson(undefined), /undefined at \$\./);
  assert.throws(() => canonicalJson({ list: [1, undefined] }), /undefined at \$\.list\[1\]/);
  assert.throws(() => canonicalJson({ n: Number.NaN }), /non-finite number at \$\.n/);
  assert.throws(() => canonicalJson([Infinity]), /non-finite number at \$\[0\]/);
  assert.throws(() => canonicalJson({ big: BigInt(10) }), /bigint at \$\.big/);
  assert.throws(() => canonicalJson({ fn: () => 1 }), /function at \$\.fn/);
  assert.throws(() => canonicalJson(Symbol("s")), /symbol at \$\./);
  assert.throws(() => canonicalJson({ m: new Map() }), /Map object at \$\.m/);
  assert.throws(() => canonicalJson(new (class Thing {})()), /Thing object at \$\./);
  assert.throws(() => canonicalJson(new Date(Number.NaN)), /invalid Date/);
});

test("canonicalJson rejects cycles but allows the same object twice in sibling positions", () => {
  const cyclic: Record<string, unknown> = { name: "loop" };
  cyclic.self = cyclic;
  assert.throws(() => canonicalJson(cyclic), /circular structure at \$\.self/);
  const shared = { v: 1 };
  assert.equal(canonicalJson({ a: shared, b: shared }), '{"a":{"v":1},"b":{"v":1}}');
});

test("sha256Hex matches reference vectors for strings and bytes", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex(new TextEncoder().encode("abc")), sha256Hex("abc"));
  assert.equal(sha256Hex("héllo"), "3c48591d8d098a4538f5e013dfcf406e948eac4d3277b10bf614e295d6068179");
});

test("digestOf hashes the canonical form, so equal data digests equally and different data does not", () => {
  assert.equal(digestOf({}), "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a");
  assert.equal(digestOf({ b: [1, 2], a: 1 }), "8baa73198470c7bb4c3ce142a8fd651affc0310d878bb9bd159e37a573fb4874");
  assert.equal(digestOf({ b: [1, 2], a: 1 }), digestOf({ a: 1, b: [1, 2], c: undefined }));
  assert.equal(digestOf({ a: 1 }), sha256Hex(canonicalJson({ a: 1 })));
  assert.notEqual(digestOf({ a: [1, 2] }), digestOf({ a: [2, 1] }));
  assert.notEqual(digestOf({ a: 1 }), digestOf({ a: "1" }));
});
