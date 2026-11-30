import { test } from "node:test";
import assert from "node:assert/strict";
import { parseImportsText } from "../../plugins/webrig/scripts/lib/imports.mjs";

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

test("a template-literal dynamic import is ignored", () => {
  const src = "const name = 'x';\nconst m = await import(`./plugins/${name}`);\nconst n = await import(`fixed`);";
  assert.deepEqual(parseImportsText(src), []);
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
