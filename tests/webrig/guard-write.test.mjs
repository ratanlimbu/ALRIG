import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { tempDir, initRepo, runNode, PLUGIN } from "./helpers.mjs";
import { decideWrite } from "../../plugins/webrig/scripts/guard-write.mjs";

const GUARD = join(PLUGIN, "scripts", "guard.mjs");
// Secret-shaped names and values are built by concatenation; no test file holds a literal secret.
const ENV = "." + "env";
const ENV_EXAMPLE = ENV + ".example";
const PRIVATE_KEY = "-----BEGIN " + "PRIVATE KEY-----\nMIIabc\n-----END " + "PRIVATE KEY-----\n";
const CONN = "Account" + "Key=" + "abcdefgh12345678";
const BC_HOST = "api.businesscentral" + ".dynamics.com";

function guard(cwd, tool_name, tool_input, env = {}) {
  const input = JSON.stringify({ cwd, tool_name, tool_input, hook_event_name: "PreToolUse" });
  return runNode(GUARD, ["write"], { cwd, input, env: { CLAUDE_PLUGIN_DATA: join(cwd, "..", "cache"), ...env } });
}

/** A repo with no profile anywhere: the write guard applies no rule there (section 23.7). */
function unprofiled(t, files = {}) {
  const ws = tempDir("wr-gw-", t);
  const root = join(ws, "app");
  initRepo(root, { "src/a.ts": "export const a = 1;\n", ...files });
  return { ws, root };
}

/** A profiled repo with a minimal profile; `files` may replace the profile. */
function repo(t, files = {}) {
  return unprofiled(t, { ".claude/webrig.json": JSON.stringify({ schemaVersion: 1, repos: [{ id: "app", path: "." }] }), ...files });
}

/** The systemMessage the guard printed on stdout, or null when it printed nothing. */
function notice(r) {
  if (!r.stdout.trim()) return null;
  return JSON.parse(r.stdout).systemMessage;
}

function profiled(t, profile, files = {}) {
  return repo(t, { ".claude/webrig.json": JSON.stringify({ schemaVersion: 1, ...profile }), ...files });
}

const write = (root, rel, content) => ["Write", { file_path: join(root, ...rel.split("/")), content }];
const edit = (root, rel, old_string, new_string, extra = {}) =>
  ["Edit", { file_path: join(root, ...rel.split("/")), old_string, new_string, ...extra }];

// ---------------------------------------------------------------- secrets

test("Write of a new file holding a private key is blocked and names the pattern, not the value", (t) => {
  const { root } = repo(t);
  const r = guard(root, ...write(root, "src/new.ts", "export const k = `" + PRIVATE_KEY + "`;\n"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /This edit writes a secret \(private-key\)\. Read it from configuration instead\./);
  assert.doesNotMatch(r.stderr, /MIIabc/);
});

test("Edit that keeps an existing secret line and adds an unrelated line is allowed", (t) => {
  const { root } = repo(t, { "src/cfg.ts": "export const c = \"" + CONN + "\";\nexport const x = 1;\n" });
  const r = guard(root, ...edit(root, "src/cfg.ts", "export const x = 1;\n", "export const x = 1;\nexport const y = 2;\n"));
  assert.equal(r.code, 0, r.stderr);
});

test("Edit that adds a second secret of the same kind is blocked", (t) => {
  const { root } = repo(t, { "src/cfg.ts": "export const c = \"" + CONN + "\";\nexport const x = 1;\n" });
  const r = guard(root, ...edit(root, "src/cfg.ts", "export const x = 1;", "export const x = \"" + CONN + "\";"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /connection-string-key/);
});

test("Edit with replace_all multiplies a secret and is blocked", (t) => {
  const { root } = repo(t, { "src/b.ts": "const a = X;\nconst b = X;\n" });
  const r = guard(root, ...edit(root, "src/b.ts", "X", "\"" + CONN + "\"", { replace_all: true }));
  assert.equal(r.code, 2, r.stderr);
  assert.equal(guard(root, ...edit(root, "src/b.ts", "missing", "const c = 3;")).code, 0);
});

test("Write to .env is blocked; .env.example is allowed", (t) => {
  const { root } = repo(t);
  const r = guard(root, ...write(root, ENV, "A=1\n"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\.env/);
  assert.match(r.stderr, /secret file/);
  assert.equal(guard(root, ...write(root, ENV_EXAMPLE, "A=\n")).code, 0);
});

test("a secret-file block message names a trailing-dot target and ends with one period", (t) => {
  const { root } = repo(t);
  for (const env of [{}, { WEBRIG_TEST_THROW: "1" }]) {
    const r = guard(root, ...write(root, ENV + ".", "A=1\n"), env);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /\.env\./);
    assert.doesNotMatch(r.stderr, /\.\.(\s|$)/, `message with ${JSON.stringify(env)}`);
  }
});

test("NotebookEdit adding a private key to a cell is blocked", (t) => {
  const { root } = repo(t, { "nb.ipynb": "{\"cells\": []}\n" });
  const r = guard(root, "NotebookEdit", { notebook_path: join(root, "nb.ipynb"), new_source: PRIVATE_KEY });
  assert.equal(r.code, 2, r.stderr);
  assert.equal(guard(root, "NotebookEdit", { notebook_path: join(root, "nb.ipynb"), new_source: "x = 1" }).code, 0);
});

test("a .al file holding a private key is allowed", (t) => {
  const { root } = repo(t);
  assert.equal(guard(root, ...write(root, "al/Cod1.Codeunit.al", "// " + PRIVATE_KEY)).code, 0);
});

test("profile secrets.files block writes to a profiled secret file", (t) => {
  const { root } = profiled(t, { repos: [{ id: "app", path: "." }], secrets: { files: ["config/*.secret.json"] } });
  assert.equal(guard(root, ...write(root, "config/x.secret.json", "{}")).code, 2);
  assert.equal(guard(root, ...write(root, "config/x.json", "{}")).code, 0);
});

test("replacing one secret value with another is blocked, by Write and by Edit", (t) => {
  const v1 = CONN;
  const v2 = "Account" + "Key=" + "zyxwvuts87654321";
  const { root } = repo(t, { "src/cfg.ts": "export const c = \"" + v1 + "\";\nexport const x = 1;\n" });
  const w = guard(root, ...write(root, "src/cfg.ts", "export const c = \"" + v2 + "\";\nexport const x = 1;\n"));
  assert.equal(w.code, 2, w.stderr);
  assert.doesNotMatch(w.stderr, /zyxwvuts|abcdefgh/);
  assert.equal(guard(root, ...edit(root, "src/cfg.ts", v1, v2)).code, 2);
  assert.equal(guard(root, ...write(root, "src/cfg.ts", "export const c = \"" + v1 + "\";\nexport const x = 2;\n")).code, 0);
});

test("NotebookEdit takes its path from notebook_path", (t) => {
  const { root } = repo(t);
  const r = guard(root, "NotebookEdit", { file_path: join(root, "nb.ipynb"), notebook_path: join(root, ENV), new_source: "x" });
  assert.equal(r.code, 2, r.stderr);
});

// ---------------------------------------------------------------- CRLF

const CRLF_FILE = "export const a = 1;\r\nexport const b = 2;\r\n";
const CRLF_OLD = "export const a = 1;\nexport const b = 2;";

test("a multi-line Edit on a CRLF file is judged on the LF-normalised text", (t) => {
  const profile = { ...FORBIDDEN_PROFILE, repos: [{ ...FORBIDDEN_PROFILE.repos[0], tiers: ["spa"], tierPaths: { spa: "src" } }],
    invariants: [{ ...REDIS_BAN, allowedIn: ["app:src/shared-state/**"] }] };
  const { root } = profiled(t, profile, { "src/c.ts": CRLF_FILE });
  const add = (text) => edit(root, "src/c.ts", CRLF_OLD, text + "\n" + CRLF_OLD);
  assert.equal(guard(root, ...add("const k = `" + PRIVATE_KEY + "`;")).code, 2);
  const f = guard(root, ...add("const u = \"" + BC_HOST + "\";"));
  assert.equal(f.code, 2, f.stderr);
  assert.match(f.stderr, /no-bc-from-browser/);
  assert.equal(guard(root, ...add("import { createClient } from \"redis\";")).code, 2);
  assert.equal(guard(root, ...add("const z = 3;")).code, 0);
});

test("an Edit whose old_string is not found is judged as if new_string were appended", (t) => {
  const { root } = repo(t);
  assert.equal(guard(root, ...edit(root, "src/a.ts", "not in the file", PRIVATE_KEY)).code, 2);
  assert.equal(guard(root, ...edit(root, "src/a.ts", "not in the file", "const z = 3;")).code, 0);
});

// ---------------------------------------------------------------- forbidden

const FORBIDDEN_PROFILE = {
  repos: [{ id: "app", path: ".", tiers: ["spa", "api"], tierPaths: { spa: "apps/web", api: "apps/api" } }],
  forbidden: [{ id: "no-bc-from-browser", rule: "The browser never calls Business Central.",
    pattern: "api\\.businesscentral\\.dynamics\\.com", in: ["spa"] }],
};

test("forbidden pattern added in its tier is blocked; outside the tier it is allowed", (t) => {
  const files = { "apps/web/x.ts": "export const u = 1;\n", "apps/api/x.ts": "export const u = 1;\n" };
  const { root } = profiled(t, FORBIDDEN_PROFILE, files);
  const add = (rel) => edit(root, rel, "export const u = 1;", "export const u = \"https://" + BC_HOST + "\";");
  const r = guard(root, ...add("apps/web/x.ts"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /no-bc-from-browser/);
  assert.equal(guard(root, ...add("apps/api/x.ts")).code, 0);
});

test("an existing forbidden match does not block an unrelated edit; a repoId:path scope works", (t) => {
  const profile = { ...FORBIDDEN_PROFILE, forbidden: [{ ...FORBIDDEN_PROFILE.forbidden[0], in: ["app:apps/web/**"] }] };
  const { root } = profiled(t, profile, { "apps/web/x.ts": "const u = \"" + BC_HOST + "\";\nconst v = 1;\n" });
  assert.equal(guard(root, ...edit(root, "apps/web/x.ts", "const v = 1;", "const v = 2;")).code, 0);
  assert.equal(guard(root, ...edit(root, "apps/web/x.ts", "const v = 1;", "const v = \"" + BC_HOST + "\";")).code, 2);
});

test("an invalid forbidden regex is skipped with a one-time notice; the other rules still apply", (t) => {
  const profile = { ...FORBIDDEN_PROFILE, forbidden: [{ id: "bad", rule: "r", pattern: "([", in: ["spa"] },
    FORBIDDEN_PROFILE.forbidden[0]] };
  const { root } = profiled(t, profile, { "apps/web/x.ts": "x\n" });
  const r = guard(root, ...write(root, "apps/web/x.ts", "y\n"));
  assert.equal(r.code, 0, r.stderr);
  assert.match(notice(r), /^The WEBRIG profile .*webrig\.json has a rule the write guard cannot apply \(forbidden\[0\]\.pattern is not a valid regular expression\), so that rule is skipped; fix it or run \/webrig:scan\.$/);
  const again = guard(root, ...write(root, "apps/web/x.ts", "z\n"));
  assert.equal(again.code, 0, again.stderr);
  assert.equal(notice(again), null);
  assert.equal(guard(root, ...write(root, "apps/web/x.ts", "const u = \"" + BC_HOST + "\";\n")).code, 2);
});

test("an import-ban whose module is not a string is skipped, not a block", (t) => {
  const inv = { id: "x", source: "D1", kind: "import-ban", module: 5, allowedIn: [] };
  const { root } = profiled(t, { repos: [{ id: "api", path: "." }], invariants: [inv] });
  const r = guard(root, ...write(root, "src/a.ts", "export const a = 2;\n"));
  assert.equal(r.code, 0, r.stderr);
  assert.match(notice(r), /invariants\[0\]\.module must be a non-empty string/);
});

test("a call-budget with no command does not block a write", (t) => {
  const inv = { id: "budget", source: "D9", kind: "call-budget", plane: "host", perRequest: 0 };
  const { root } = profiled(t, { repos: [{ id: "api", path: "." }], invariants: [inv] });
  const r = guard(root, ...write(root, "src/a.ts", "export const a = 2;\n"));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(notice(r), null);
});

test("a profile whose top level is not an object blocks nothing but secrets, with a notice", (t) => {
  const { root } = repo(t, { ".claude/webrig.json": "[1]" });
  const r = guard(root, ...write(root, "src/z.ts", "x"));
  assert.equal(r.code, 0, r.stderr);
  assert.match(notice(r), /^The WEBRIG profile .*webrig\.json cannot be applied \(it is not a JSON object\), so only the secret rules apply to edits; fix it or run \/webrig:scan\.$/);
  assert.equal(guard(root, ...write(root, "src/z.ts", PRIVATE_KEY)).code, 2);
});

test("a profile with a JSON syntax error names its line and column in the notice", (t) => {
  const { root } = repo(t, { ".claude/webrig.json": "{\n  \"repos\": [],\n}" });
  const r = guard(root, ...write(root, "src/z.ts", "x"));
  assert.equal(r.code, 0, r.stderr);
  assert.match(notice(r), /cannot be applied \(not valid JSON at line 3, column 1\)/);
});

// ---------------------------------------------------------------- invariants

const API = (invariants) => ({ repos: [{ id: "api", path: ".", tiers: ["api"] }], invariants });
const REDIS_BAN = { id: "shared-state-through-interface", source: "D17", kind: "import-ban",
  module: "redis", allowedIn: ["api:src/shared-state/redis-store.ts"] };

test("import-ban: a new import of the banned module outside allowedIn is blocked, inside it is allowed", (t) => {
  const { root } = profiled(t, API([REDIS_BAN]), { "src/shared-state/redis-store.ts": "export {};\n" });
  const line = "import { createClient } from \"redis/x\";\n";
  const r = guard(root, ...write(root, "src/a.ts", line + "export const a = 1;\n"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /This edit adds an import of redis, which invariant shared-state-through-interface \(D17\) allows only in api:src\/shared-state\/redis-store\.ts\. Move the code there or change the invariant\./);
  assert.equal(guard(root, ...write(root, "src/shared-state/redis-store.ts", line)).code, 0);
  assert.equal(guard(root, ...write(root, "src/b.ts", "import x from \"redis-mock\";\n")).code, 0);
});

test("import-ban with no allowedIn says the module is allowed nowhere", (t) => {
  const { root } = profiled(t, API([{ ...REDIS_BAN, allowedIn: [] }]));
  const r = guard(root, ...write(root, "src/a.ts", "import \"redis\";\n"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /This edit adds an import of redis, which invariant shared-state-through-interface \(D17\) does not allow anywhere\. Remove the import or change the invariant\./);
});

test("import-ban: an edit to a file that already imports the module, adding an unrelated line, is allowed", (t) => {
  const { root } = profiled(t, API([REDIS_BAN]), { "src/old.ts": "import { createClient } from \"redis\";\nexport const a = 1;\n" });
  assert.equal(guard(root, ...edit(root, "src/old.ts", "export const a = 1;", "export const a = 2;")).code, 0);
});

test("import-ban: a module given as repoId:path matches a relative import of that file", (t) => {
  const inv = { id: "store-only", source: "D18", kind: "import-ban", module: "api:src/store/db.ts", allowedIn: ["api:src/store/**"] };
  const { root } = profiled(t, API([inv]), { "src/store/db.ts": "export {};\n" });
  assert.equal(guard(root, ...write(root, "src/web/a.ts", "import { db } from \"../store/db.js\";\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/store/b.ts", "import { db } from \"./db\";\n")).code, 0);
  assert.equal(guard(root, ...write(root, "src/web/c.ts", "import { x } from \"../store/other\";\n")).code, 0);
});

const CALL_BAN = { id: "no-control-plane-on-request-path", source: "D20", kind: "call-ban",
  client: "api:src/bc/host-client.ts", bannedIn: ["api:src/modules/**"] };

test("call-ban: a new relative import of the client in a banned path is blocked", (t) => {
  const { root } = profiled(t, API([CALL_BAN]), { "src/bc/host-client.ts": "export {};\n", "src/modules/x/a.ts": "export const a = 1;\n" });
  const r = guard(root, ...edit(root, "src/modules/x/a.ts", "export const a = 1;", "import \"../../bc/host-client\";\nexport const a = 1;"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /no-control-plane-on-request-path/);
  assert.equal(guard(root, ...write(root, "src/modules/x/b.ts", "import { h } from \"../../bc/host-client.js\";\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/other/b.ts", "import { h } from \"../bc/host-client\";\n")).code, 0);
});

test("call-ban: an import of a client not yet on disk is blocked, relative or through paths", (t) => {
  const { root } = profiled(t, API([CALL_BAN]), {
    "tsconfig.json": "{ \"compilerOptions\": { \"paths\": { \"@/*\": [\"src/*\"] } } }\n" });
  assert.equal(guard(root, ...write(root, "src/modules/x.ts", "import { h } from '../bc/host-client';\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/modules/y.ts", "import { h } from \"../bc/host-client.js\";\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/modules/z.ts", "import { h } from \"@/bc/host-client\";\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/modules/w.ts", "import { h } from \"../bc/other\";\n")).code, 0);
});

test("import-ban: a repoId:path module not yet on disk is blocked", (t) => {
  const inv = { id: "store-only", source: "D18", kind: "import-ban", module: "api:src/store/db.ts", allowedIn: ["api:src/store/**"] };
  const { root } = profiled(t, API([inv]));
  assert.equal(guard(root, ...write(root, "src/web/a.ts", "import { db } from \"../store/db\";\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/store/b.ts", "import { db } from \"./db\";\n")).code, 0);
});

test("an invariant without source does not block writes", (t) => {
  const { root } = profiled(t, API([{ id: "judged", kind: "review", rule: "Headers only select." }]));
  const r = guard(root, ...write(root, "src/a.ts", "export const a = 3;\n"));
  assert.equal(r.code, 0, r.stderr);
});

test("call-ban: an import of the client through a tsconfig paths alias is blocked", (t) => {
  const { root } = profiled(t, API([CALL_BAN]), { "src/bc/host-client.ts": "export {};\n",
    "tsconfig.json": "{ // aliases\n \"compilerOptions\": { \"paths\": { \"@/*\": [\"src/*\"] } } }\n" });
  assert.equal(guard(root, ...write(root, "src/modules/x/c.ts", "import { h } from \"@/bc/host-client\";\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/modules/x/d.ts", "import { h } from \"@/bc/other\";\n")).code, 0);
});

test("pattern-ban honours in and exceptIn and judges only what the edit adds", (t) => {
  const inv = { id: "no-mock", source: "R4", kind: "pattern-ban", pattern: "mockData", in: ["api:src/**"], exceptIn: ["api:src/test/**"] };
  const { root } = profiled(t, API([inv]), { "src/old.ts": "const m = mockData;\nconst v = 1;\n" });
  assert.equal(guard(root, ...write(root, "src/a.ts", "const m = mockData;\n")).code, 2);
  assert.equal(guard(root, ...write(root, "src/test/a.ts", "const m = mockData;\n")).code, 0);
  assert.equal(guard(root, ...edit(root, "src/old.ts", "const v = 1;", "const v = 2;")).code, 0);
});

test("outside a profiled workspace the write guard applies no rule", (t) => {
  const { root } = unprofiled(t);
  for (const [rel, content] of [["src/k.ts", PRIVATE_KEY], [ENV, "A=1\n"], ["src/c.ts", "const c = \"" + CONN + "\";\n"]]) {
    const r = guard(root, ...write(root, rel, content));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "");
  }
});

test("a target outside every profiled repo, beside a profiled one, gets no rule", (t) => {
  const { ws } = profiled(t, FORBIDDEN_PROFILE);
  const other = join(ws, "other");
  initRepo(other, { "apps/web/x.ts": "x\n" });
  assert.equal(guard(other, ...write(other, "apps/web/x.ts", BC_HOST)).code, 0);
  assert.equal(guard(other, ...write(other, "apps/web/y.ts", PRIVATE_KEY)).code, 0);
});

test("an unparseable profile still blocks secrets and allows a normal write", (t) => {
  const { root } = repo(t, { ".claude/webrig.json": "{ \"schemaVersion\": 1, " });
  assert.equal(guard(root, ...write(root, "src/z.ts", PRIVATE_KEY)).code, 2);
  assert.equal(guard(root, ...write(root, ENV, "A=1\n")).code, 2);
  const r = guard(root, ...write(root, "src/z.ts", "x"));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(guard(root, ...write(root, ".claude/webrig.json", "{ \"schemaVersion\": 1 }")).code, 0);
});

test("a profile whose repos cannot be applied skips the profile rules, not the secret rules", (t) => {
  for (const repos of [{ api: { path: "." } }, [{ id: "api", path: 5 }]]) {
    const { root } = profiled(t, { repos, invariants: [REDIS_BAN] });
    const r = guard(root, ...write(root, "src/a.ts", "import { createClient } from \"redis\";\n"));
    assert.equal(r.code, 0, r.stderr);
    assert.match(notice(r), /cannot be applied/);
    assert.equal(guard(root, ...write(root, "src/b.ts", PRIVATE_KEY)).code, 2);
  }
});

test("a malformed repos still blocks writes to the profile's secret files, under a well-formed repo or workspace-relative", (t) => {
  for (const repos of [{ app: { path: "." } }, [{ id: "app", path: "." }, { path: 5 }]]) {
    // Under the well-formed repo app, with the workspace one folder up.
    const under = profiled(t, { repos, workspaceRoot: "..", secrets: { files: ["app/config/prod.json"] } });
    const r = guard(under.root, ...write(under.root, "config/prod.json", "{}"));
    assert.equal(r.code, 2, `${JSON.stringify(repos)}: ${r.stderr}`);
    assert.match(r.stderr, /^This edit writes to prod\.json, which is a secret file\./);
    assert.match(r.stderr, /cannot be applied/, "the profile notice comes with the block");
    assert.equal(guard(under.root, ...write(under.root, "config/other.json", "{}")).code, 0);
    // Workspace-relative, with the workspace at the repo.
    const rel = profiled(t, { repos, secrets: { files: ["config/*.secret.json"] } });
    assert.equal(guard(rel.root, ...write(rel.root, "config/x.secret.json", "{}")).code, 2, JSON.stringify(repos));
    assert.equal(guard(rel.root, ...edit(rel.root, "config/x.secret.json", "", "{}")).code, 2, JSON.stringify(repos));
    assert.equal(guard(rel.root, ...write(rel.root, "config/x.json", "{}")).code, 0);
  }
});

test("a malformed workspaceRoot still blocks writes to the profile's secret files", (t) => {
  const { root } = profiled(t, { workspaceRoot: 5, secrets: { files: ["config/prod.json"] } });
  const r = guard(root, ...write(root, "config/prod.json", "{}"));
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /^This edit writes to prod\.json, which is a secret file\./);
  assert.match(r.stderr, /cannot be applied \(workspaceRoot must be a path\)/, "the profile notice comes with the block");
  assert.equal(guard(root, ...edit(root, "config/prod.json", "", "{}")).code, 2);
  assert.equal(guard(root, ...write(root, "config/other.json", "{}")).code, 0);
});

test("a profile notice is shown with the block when the same call blocks, and not again", (t) => {
  const profile = { ...FORBIDDEN_PROFILE, forbidden: [{ id: "bad", rule: "r", pattern: "([", in: ["spa"] },
    FORBIDDEN_PROFILE.forbidden[0]] };
  const { root } = profiled(t, profile, { "apps/web/x.ts": "x\n" });
  const r = guard(root, ...write(root, "apps/web/x.ts", "const u = \"" + BC_HOST + "\";\n"));
  assert.equal(r.code, 2, r.stderr);
  const [block, notice_, ...rest] = r.stderr.replace(/\n$/, "").split("\n\n");
  assert.match(block, /^This edit adds text that forbidden rule no-bc-from-browser bans in app:apps\/web\/x\.ts\. Remove it or change the rule\.$/);
  assert.match(notice_, /^The WEBRIG profile .*webrig\.json has a rule the write guard cannot apply \(forbidden\[0\]\.pattern is not a valid regular expression\), so that rule is skipped; fix it or run \/webrig:scan\.$/);
  assert.deepEqual(rest, []);
  assert.equal(r.stdout, "");
  const again = guard(root, ...write(root, "apps/web/x.ts", "y\n"));
  assert.equal(again.code, 0, again.stderr);
  assert.equal(notice(again), null);
});

test("the read and write guards each show a profile notice once, under their own key", (t) => {
  const { root } = repo(t, { ".claude/webrig.json": "{ \"schemaVersion\": 1, " });
  const read = (r) => runNode(GUARD, ["read"], { cwd: root, env: { CLAUDE_PLUGIN_DATA: join(root, "..", "cache") },
    input: JSON.stringify({ cwd: root, tool_name: "Read", tool_input: { file_path: join(root, r) }, hook_event_name: "PreToolUse" }) });
  assert.match(notice(read("src/a.ts")) ?? "", /cannot be read/);
  assert.match(notice(guard(root, ...write(root, "src/z.ts", "x"))) ?? "", /cannot be applied/);
  assert.equal(notice(read("src/a.ts")), null);
  assert.equal(notice(guard(root, ...write(root, "src/z.ts", "y"))), null);
});

test("a block message for a path with a trailing dot ends with one period", (t) => {
  const profile = { repos: [{ id: "app", path: "." }],
    forbidden: [{ id: "no-host", rule: "r", pattern: "businesscentral", in: ["app:src/**"] }],
    invariants: [{ id: "no-mock", source: "R4", kind: "pattern-ban", pattern: "mockData", in: ["app:src/**"] }] };
  const { root } = profiled(t, profile);
  for (const [content, text] of [["const u = \"" + BC_HOST + "\";\n", "forbidden rule no-host"], ["const m = mockData;\n", "invariant no-mock (R4)"]]) {
    const r = guard(root, ...write(root, "src/x.ts.", content));
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, new RegExp(`${text.replace(/[()]/g, "\\$&")} bans in app:src/x\\.ts\\. Remove it`));
    assert.doesNotMatch(r.stderr, /\.\.(\s|$)/);
  }
});

test("secrets.files applies in a git worktree of a profiled repo", (t) => {
  const { ws, root } = profiled(t, { repos: [{ id: "app", path: "." }], workspaceRoot: "..",
    secrets: { files: ["app/config/*.secret.json"] } });
  const tree = join(ws, "app-wt");
  execFileSync("git", ["worktree", "add", "-q", "--detach", tree, "main"], { cwd: root, stdio: "ignore" });
  t.after(() => { try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: root, stdio: "ignore" }); } catch { /* temp */ } });
  assert.equal(guard(tree, ...write(tree, "config/x.secret.json", "{}")).code, 2);
  assert.equal(guard(tree, ...write(tree, "config/x.json", "{}")).code, 0);
});

test("on win32 a write to a path with trailing dots or spaces is judged as the file Windows opens", (t) => {
  if (process.platform !== "win32") return t.skip("Windows drops trailing dots and spaces; POSIX does not");
  const { root } = profiled(t, { repos: [{ id: "app", path: "." }], workspaceRoot: "..",
    secrets: { files: ["app/config/prod.json"] } });
  for (const rel of [ENV + ".", "config/prod.json.", "config/prod.json ", "appsettings" + ".Production.json."]) {
    assert.equal(guard(root, ...write(root, rel, "{}")).code, 2, `Write of "${rel}"`);
  }
  assert.equal(guard(root, ...write(root, "config/other.json.", "{}")).code, 0, "Write of other.json.");
});

test("secrets.files applies in a worktree of the profile's own repo outside the workspace folder", (t) => {
  const { root } = profiled(t, { repos: [{ id: "app", path: "." }], workspaceRoot: "..",
    secrets: { files: ["app/config/prod.json"] } }, { "config/prod.json": "{}" });
  // workspaceRoot ".." read from the worktree's own profile copy would point at neither location.
  const trees = [join(root, ".claude", "worktrees", "w1"), join(tempDir("wr-gw-far-", t), "deep", "w2")];
  for (const tree of trees) {
    execFileSync("git", ["worktree", "add", "-q", "--detach", tree, "main"], { cwd: root, stdio: "ignore" });
    t.after(() => { try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: root, stdio: "ignore" }); } catch { /* temp */ } });
  }
  for (const tree of trees) {
    assert.equal(guard(tree, ...write(tree, "config/prod.json", "{ \"a\": 1 }")).code, 2, `Write in ${tree}`);
    assert.equal(guard(tree, ...edit(tree, "config/prod.json", "{}", "{ \"a\": 1 }")).code, 2, `Edit in ${tree}`);
    assert.equal(guard(tree, ...write(tree, "config/other.json", "{}")).code, 0, `Write of other.json in ${tree}`);
  }
});

// ---------------------------------------------------------------- fail-safe (budget: tests/webrig/budget/)

test("fail-safe: WEBRIG_TEST_THROW blocks a.ts through onFailure (exit 1) and .env with exit 2", (t) => {
  const { root } = unprofiled(t);
  const env = { WEBRIG_TEST_THROW: "1" };
  assert.equal(guard(root, ...write(root, "a.ts", "x"), env).code, 1);
  const r = guard(root, ...write(root, ENV, "A=1"), env);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\.env/);
});

test("decideWrite never throws on malformed input", () => {
  assert.equal(decideWrite(null).block, false);
  assert.equal(decideWrite({ cwd: 5, tool_name: "Write", tool_input: { file_path: ENV } }).block, true);
  assert.equal(decideWrite({ cwd: process.cwd(), tool_name: "Write", tool_input: { file_path: 7 } }).block, false);
});

