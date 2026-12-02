import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { runProjectCommand } from "../../plugins/webrig/scripts/lib/command.mjs";

// Secret-shaped values are built by concatenation; no test file holds a literal secret.
const KEY = "Account" + "Key=" + "abcdefgh12345678";

function workspace(t, repos, extra = {}) {
  const root = tempDir("wr-scan-", t);
  const entries = [];
  for (const [id, { files, ...entry }] of Object.entries(repos)) {
    initRepo(join(root, id), { ".gitignore": "node_modules/\n", ...files });
    entries.push({ id, path: `../${id}`, tiers: ["api"], ...entry });
  }
  const first = Object.keys(repos)[0];
  const profile = { schemaVersion: 1, workspaceRoot: "..", repos: entries, invariants: [], forbidden: [], planned: [],
    secrets: { files: [] }, ...extra };
  return openWorkspace(join(root, first, ".claude", "webrig.json"), profile);
}

test("filesOf excludes a secrets.files match", (t) => {
  const ws = workspace(t, { api: { files: { "src/x.ts": "export const x = 1;\n", "config/app.cfg": KEY + "\n" } } },
    { secrets: { files: ["api/config/app.cfg"] } });
  const st = scanState(ws);
  const files = st.filesOf(st.repos[0]);
  assert.ok(files.includes("src/x.ts"));
  assert.ok(!files.includes("config/app.cfg"));
  assert.equal(st.readSource(st.repos[0], "config/app.cfg"), null);
  assert.equal(st.readSource(st.repos[0], "src/x.ts"), "export const x = 1;\n");
});

test("sourceOf reads through the secret gate, once, and parses Shapes only when they are asked for", (t) => {
  const ws = workspace(t, { api: { files: { "src/x.ts": "export const x = 1;\r\nexport const y = 2;\n", "config/app.ts": KEY + "\n" } } },
    { secrets: { files: ["api/config/app.ts"] } });
  const parsed = [];
  const st = scanState(ws, { parse: (text, ts, file) => { parsed.push(file); return { partial: false, file }; } });
  const repo = st.repos[0];
  assert.equal(st.sourceOf(repo, "config/app.ts"), null);
  assert.equal(st.sourceOf(repo, "src/missing.ts"), null);
  const src = st.sourceOf(repo, "src/x.ts");
  assert.equal(st.sourceOf(repo, "src/x.ts"), src);
  assert.deepEqual(src.lines, ["export const x = 1;", "export const y = 2;", ""]);
  assert.deepEqual(parsed, []);
  assert.equal(src.shapes, src.shapes);
  assert.deepEqual(parsed, ["api:src/x.ts"]);
});

test("refFiles probes the extension", (t) => {
  const ws = workspace(t, { api: { files: { "src/x.ts": "export const x = 1;\n" } } });
  const r = scanState(ws).refFiles("api:src/x");
  assert.deepEqual(r.files, ["src/x.ts"]);
});

test("tierFiles honours tierPaths", (t) => {
  const ws = workspace(t, {
    web: { files: { "src/a.ts": "a\n", "other/b.ts": "b\n" }, tiers: ["spa"], tierPaths: { spa: "src/**" } },
    api: { files: { "src/c.ts": "c\n" } },
  });
  const m = scanState(ws).tierFiles("spa");
  assert.deepEqual([...m.get("web")], ["src/a.ts"]);
  assert.equal(m.get("api").size, 0);
});

test("holdsTier follows section 6.1", (t) => {
  const ws = workspace(t, { api: { files: { "a.ts": "a\n" }, tiers: ["api"], tierPaths: { spa: "ui/**" } } });
  const st = scanState(ws);
  assert.equal(st.holdsTier("api"), true);
  assert.equal(st.holdsTier("spa"), true);
  assert.equal(st.holdsTier("worker"), false);
  assert.equal(st.holdsTier("bc-standard"), false);
  assert.equal(st.holdsTier("partner-api"), false);
});

test("holdsTier counts bc.apps roles and partners", (t) => {
  const ws = workspace(t, { api: { files: { "a.ts": "a\n" } } },
    { bc: { apps: [{ id: "core", role: "bc-standard" }] }, partners: [{ id: "Contoso" }] });
  const st = scanState(ws);
  assert.equal(st.holdsTier("bc-standard"), true);
  assert.equal(st.holdsTier("partner-api"), true);
});

test("runProjectCommand reports a failure with a redacted reason", (t) => {
  const ws = workspace(t, { api: { files: { "a.ts": "a\n" } } });
  const repo = scanState(ws).repos[0];
  const bad = runProjectCommand(repo, `node -e "console.error('${KEY}'); process.exit(3)"`);
  assert.equal(bad.ok, false);
  assert.ok(!bad.reason.includes("abcdefgh12345678"), bad.reason);
  const plain = runProjectCommand(repo, `node -e "process.exit(3)"`);
  assert.equal(plain.ok, false);
  assert.ok(plain.reason.length > 0);
  assert.deepEqual(runProjectCommand(repo, `node -e "0"`), { ok: true, reason: "" });
});
