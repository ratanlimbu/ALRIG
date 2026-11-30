import { test } from "node:test";
import assert from "node:assert/strict";
import { matchGlob, toPosix, globBase } from "../../plugins/webrig/scripts/lib/glob.mjs";

test("star stays in a segment", () => {
  assert.ok(matchGlob("src/*.ts", "src/a.ts"));
  assert.ok(!matchGlob("src/*.ts", "src/x/a.ts"));
});
test("globstar spans segments, including zero", () => {
  assert.ok(matchGlob("src/**/*.ts", "src/a.ts"));
  assert.ok(matchGlob("src/**/*.ts", "src/x/y/a.ts"));
  assert.ok(matchGlob("src/**", "src/x/y"));
});
test("braces and ?", () => {
  assert.ok(matchGlob("a.{ts,tsx}", "a.tsx"));
  assert.ok(matchGlob("?.ts", "a.ts"));
  assert.ok(!matchGlob("?.ts", "ab.ts"));
});
test("regex metacharacters are literal", () => {
  assert.ok(matchGlob("a+b(1).ts", "a+b(1).ts"));
  assert.ok(!matchGlob("a.ts", "aXts"));
});
test("case option", () => {
  assert.ok(matchGlob("Src/A.ts", "src/a.ts", { caseInsensitive: true }));
  assert.ok(!matchGlob("Src/A.ts", "src/a.ts", { caseInsensitive: false }));
});
test("backslashes normalised", () => {
  assert.equal(toPosix("a\\b\\c.ts"), "a/b/c.ts");
});
test("globBase", () => {
  assert.equal(globBase("src/modules/**/*.ts"), "src/modules");
  assert.equal(globBase("**/*.ts"), "");
});
