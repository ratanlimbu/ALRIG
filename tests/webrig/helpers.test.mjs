import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir, writeTree, initRepo, commitAll, runNode, PLUGIN } from "./helpers.mjs";

test("PLUGIN points at plugins/webrig", () => {
  assert.ok(existsSync(join(PLUGIN, ".claude-plugin", "plugin.json")));
});

test("tempDir is removed after the test", async (t) => {
  let dir;
  await t.test("inner", (inner) => { dir = tempDir("h-", inner); assert.ok(existsSync(dir)); });
  assert.equal(existsSync(dir), false);
});

test("writeTree creates nested files", (t) => {
  const d = tempDir("h-", t);
  writeTree(d, { "a/b/c.txt": "x", "d.txt": "y" });
  assert.equal(readFileSync(join(d, "a", "b", "c.txt"), "utf8"), "x");
  assert.equal(readFileSync(join(d, "d.txt"), "utf8"), "y");
});

test("initRepo and commitAll return distinct shas", (t) => {
  const d = tempDir("h-", t);
  const a = initRepo(d, { "f.txt": "1" });
  assert.match(a, /^[0-9a-f]{40}$/);
  writeTree(d, { "f.txt": "2" });
  const b = commitAll(d, "second");
  assert.match(b, /^[0-9a-f]{40}$/);
  assert.notEqual(a, b);
});

test("runNode returns code, stdout, stderr and honours input and env", (t) => {
  const d = tempDir("h-", t);
  writeTree(d, { "s.cjs": "process.stdout.write(process.env.X + ':' + require('node:fs').readFileSync(0,'utf8'));process.stderr.write('e');process.exit(3)" });
  const r = runNode(join(d, "s.cjs"), [], { input: "in", env: { X: "v" } });
  assert.deepEqual(r, { code: 3, stdout: "v:in", stderr: "e" });
});
