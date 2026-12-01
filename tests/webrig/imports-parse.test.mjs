import { test } from "node:test";
import assert from "node:assert/strict";
import { parseImportsText, parseJsonc } from "../../plugins/webrig/scripts/lib/imports.mjs";

test("import … from, including multi-line and type-only imports", () => {
  const src = [
    'import a from "a";',
    "import { b, c } from 'b';",
    "import {",
    "  d,",
    "  e,",
    '} from "@scope/d";',
    'import * as f from "./f.js";',
    'import type { G } from "../g";',
  ].join("\n");
  assert.deepEqual(parseImportsText(src), ["a", "b", "@scope/d", "./f.js", "../g"]);
});

test("side-effect import", () => {
  assert.deepEqual(parseImportsText('import "./polyfill";\nimport\'side\';'), ["./polyfill", "side"]);
});

test("export … from", () => {
  const src = 'export { x } from "./x";\nexport * from "y";\nexport * as z from \'z/sub\';';
  assert.deepEqual(parseImportsText(src), ["./x", "y", "z/sub"]);
});

test("require and dynamic import", () => {
  const src = 'const r = require("redis");\nconst m = await import(\'./m.mjs\');\nrequire ( "spaced" );';
  assert.deepEqual(parseImportsText(src), ["redis", "./m.mjs", "spaced"]);
});

test("specifiers inside line and block comments are ignored", () => {
  const src = [
    '// import a from "commented";',
    '/* import b from "block";',
    '   require("block2") */',
    'import c from "real"; // require("tail")',
  ].join("\n");
  assert.deepEqual(parseImportsText(src), ["real"]);
});

test("a template-literal dynamic import with a substitution is ignored", () => {
  const src = "const name = 'x';\nconst m = await import(`./plugins/${name}`);\nrequire(`./a/${name}`);";
  assert.deepEqual(parseImportsText(src), []);
});

test("a template literal with no substitution is a static specifier", () => {
  const src = "const r = require(`redis`);\nconst m = await import(`./m.js`);";
  assert.deepEqual(parseImportsText(src), ["redis", "./m.js"]);
});

test("a multi-line template literal is not code", () => {
  const src = "const doc = `\nimport a from \"inside\";\n`;\nimport b from \"outside\";";
  assert.deepEqual(parseImportsText(src), ["outside"]);
});

test("comment markers inside strings and regex literals do not hide imports", () => {
  const src = [
    'const url = "http://example.com";',
    "const re = /\\/\\*/g;",
    'import a from "after";',
    "const s = '/* not a comment';",
    'require("last");',
  ].join("\n");
  assert.deepEqual(parseImportsText(src), ["after", "last"]);
});

test("property names and identifiers ending in import or require are not imports", () => {
  const src = 'obj.import("x");\nmyrequire("y");\nobj.require("z");';
  assert.deepEqual(parseImportsText(src), []);
});

test("non-string input yields no specifiers", () => {
  assert.deepEqual(parseImportsText(undefined), []);
  assert.deepEqual(parseImportsText(""), []);
});

test("parseJsonc drops comments and trailing commas but leaves string contents alone", () => {
  const text = String.fromCharCode(0xfeff) + [
    "{",
    "  // a comment",
    '  "a": "x, }",',
    '  "b": "y, ]", /* block */',
    '  "c": [1, 2,],',
    '  "d": "q\\", ]",',
    "}",
  ].join("\n");
  assert.deepEqual(parseJsonc(text), { a: "x, }", b: "y, ]", c: [1, 2], d: 'q", ]' });
  assert.equal(parseJsonc("{ nope"), null);
  assert.equal(parseJsonc(null), null);
});
