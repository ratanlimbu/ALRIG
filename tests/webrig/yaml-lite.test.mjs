import { test } from "node:test";
import assert from "node:assert/strict";
import { readYamlLite } from "../../plugins/webrig/scripts/lib/yaml-lite.mjs";

const ok = (text) => {
  const out = readYamlLite(text);
  assert.ok(!("error" in out), `unexpected error: ${JSON.stringify(out.error)}`);
  return out.value;
};
const fails = (text, line) => {
  const out = readYamlLite(text);
  assert.ok("error" in out, `expected an error for ${JSON.stringify(text)}`);
  assert.equal(out.error.line, line);
  assert.equal(typeof out.error.reason, "string");
  assert.ok(out.error.reason.length > 0);
  return out.error;
};

const OPENAPI = [
  "# contract",
  "openapi: 3.0.0",
  "paths:",
  "  /users/{id}:",
  "    get: {}",
  "    delete: {}",
  "components:",
  "  schemas:",
  "    User:",
  "      properties:",
  "        status:",
  "          enum:",
  "            - active",
  "            - closed",
  "",
].join("\n");

const OPENAPI_VALUE = {
  openapi: "3.0.0",
  paths: { "/users/{id}": { get: {}, delete: {} } },
  components: { schemas: { User: { properties: { status: { enum: ["active", "closed"] } } } } },
};

test("an OpenAPI snippet in block style reads to the equivalent object", () => {
  assert.deepEqual(ok(OPENAPI), OPENAPI_VALUE);
});

test("the same snippet with flow enum, CRLF, lone CR and a BOM reads identically", () => {
  assert.deepEqual(ok(OPENAPI.replace(/\n/g, "\r\n")), OPENAPI_VALUE);
  assert.deepEqual(ok(OPENAPI.replace(/\n/g, "\r")), OPENAPI_VALUE);
  assert.deepEqual(ok("\uFEFF" + OPENAPI.replace(/\n/g, "\r\n")), OPENAPI_VALUE);
  assert.deepEqual(ok(OPENAPI.replace("enum:\n            - active\n            - closed", "enum: [active, closed]")), OPENAPI_VALUE);
});

test("quoted keys keep their braces", () => {
  assert.deepEqual(ok('"/a/{b}":\n  get: {}\n\'/c/{d}\': 1\n'), { "/a/{b}": { get: {} }, "/c/{d}": 1 });
});

test("scalars: only true, false, null, ~ and integers leave string form", () => {
  assert.deepEqual(
    ok("a: true\nb: false\nc: null\nd: ~\ne: 42\nf: -7\ng: 1.5\nh: 0x1F\ni: 1e3\nj: yes\nk: True\nl: text\nm: 3.0.0\n"),
    { a: true, b: false, c: null, d: null, e: 42, f: -7, g: "1.5", h: "0x1F", i: "1e3", j: "yes", k: "True", l: "text", m: "3.0.0" },
  );
});

test("quoted scalars always stay strings and honour escapes", () => {
  assert.deepEqual(
    ok("a: \"true\"\nb: '42'\nc: 'it''s'\nd: \"x\\ty\\\"z\\\\\"\ne: \"\\u0041\"\nf: \"a # b\"\ng: ''\n"),
    { a: "true", b: "42", c: "it's", d: 'x\ty"z\\', e: "A", f: "a # b", g: "" },
  );
});

test("keys are always strings, and an empty value is null", () => {
  assert.deepEqual(ok("200:\n  description: ok\ntrue: 1\nempty:\n"), { 200: { description: "ok" }, true: 1, empty: null });
});

test("comments start at line start or after whitespace, never inside quotes or words", () => {
  assert.deepEqual(
    ok("# top\na: 1 # trailing\nb: http://x/y#frag\nc: \"q # not\" # real\nd: 'q # not'\n   # indented comment\ne: it's # c\n"),
    { a: 1, b: "http://x/y#frag", c: "q # not", d: "q # not", e: "it's" },
  );
});

test("an escaped '' followed by # inside single quotes is not a comment", () => {
  assert.deepEqual(ok("a: 'it''s # x'\n"), { a: "it's # x" });
  assert.deepEqual(ok("x: {a: 'q''r # s'}\n"), { x: { a: "q'r # s" } });
});

test("block sequences: scalars, nested mappings, nested sequences, same-indent under a key", () => {
  assert.deepEqual(
    ok("list:\n- a\n- b: 1\n  c: 2\n-\n  - x\n  - y\n- - p\n  - q\nafter: 1\n"),
    { list: ["a", { b: 1, c: 2 }, ["x", "y"], ["p", "q"]], after: 1 },
  );
});

test("a top-level sequence and a lone scalar read", () => {
  assert.deepEqual(ok("- 1\n- two\n"), [1, "two"]);
  assert.equal(ok("hello\n"), "hello");
});

test("flow collections on one line, nested, with quotes", () => {
  assert.deepEqual(ok("a: [1, 'two', \"three\", [4, 5], {k: v}]\nb: {x: 1, y: [a, b], z: }\nc: []\nd: {}\n"), {
    a: [1, "two", "three", [4, 5], { k: "v" }],
    b: { x: 1, y: ["a", "b"], z: null },
    c: [],
    d: {},
  });
  assert.deepEqual(ok("a: {\"/p/{id}\": ok}\n"), { a: { "/p/{id}": "ok" } });
});

test("a leading --- is skipped and still counts as line 1; empty documents read to null", () => {
  assert.deepEqual(ok("---\na: 1\n"), { a: 1 });
  fails("---\na: &x 1\n", 2);
  for (const text of ["", "   \n\n", "# only\n", "---\n", "---\n# c\n"]) assert.equal(ok(text), null);
});

test("anchors, aliases and tags are refused with the line", () => {
  assert.equal(fails("x: &a 1\n", 1).reason, "Anchors are not supported.");
  fails("ok: 1\nx: *a\n", 2);
  fails("ok: 1\nx: !!str 1\n", 2);
  fails("&a k: 1\n", 1);
  fails("- &a 1\n", 1);
  fails("x: [&a 1]\n", 1);
});

test("block scalars are refused", () => {
  fails("desc: |\n  text\n", 1);
  fails("a: 1\ndesc: >-\n  text\n", 2);
  fails("- |\n  text\n", 1);
});

test("multi-line flow collections and unclosed quotes are refused", () => {
  fails("a: [1,\n  2]\n", 1);
  fails("a: {x: 1,\n  y: 2}\n", 1);
  fails("a: 'open\n  close'\n", 1);
  fails("a: \"open\n", 1);
});

test("malformed flow and trailing text are refused", () => {
  fails("a: ['a' 'b']\n", 1);
  fails("a: [1] x\n", 1);
  fails("a: {k}\n", 1);
  fails("a: 'x' y\n", 1);
});

test("complex keys are refused", () => {
  fails("? a\n: b\n", 1);
  fails("k: 1\n? [a]\n", 2);
});

test("inconsistent indentation is refused with the line", () => {
  fails("a:\n    b: 1\n  c: 2\n", 3);
  fails("a: 1\n  b: 2\n", 2);
  fails("a:\n  b: 1\n   c: 2\n", 3);
  fails("a:\n  - x\n  b: 1\n", 3);
  fails("- a\n  - b\n", 2);
  fails("a: 1\n- b\n", 2);
});

test("tabs in indentation are refused", () => {
  fails("a:\n\tb: 1\n", 2);
});

test("duplicate keys are refused at the second occurrence", () => {
  fails("a: 1\nb: 2\na: 3\n", 3);
  assert.deepEqual(ok("a:\n  x: 1\nb:\n  x: 2\n"), { a: { x: 1 }, b: { x: 2 } });
});

test("other unsupported forms are refused", () => {
  fails("a: b: c\n", 1);
  fails("a: 1\n---\nb: 2\n", 2);
  fails("--- x\n", 1);
  fails("just text\nmore\n", 2);
});

test("a __proto__ key stays an own data property", () => {
  const value = ok("__proto__:\n  polluted: 1\n");
  assert.deepEqual(Object.keys(value), ["__proto__"]);
  assert.equal({}.polluted, undefined);
});

test("never throws: odd input returns an error, deep nesting is bounded", () => {
  for (const bad of [undefined, null, 5, {}]) assert.ok("error" in readYamlLite(bad));
  const deep = Array.from({ length: 5000 }, (_, i) => " ".repeat(i) + "a:").join("\n");
  assert.ok("error" in readYamlLite(deep));
  assert.deepEqual(ok("a: 1\n".repeat(1).trim()), { a: 1 });
});
