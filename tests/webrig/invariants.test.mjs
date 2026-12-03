import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createRequire } from "node:module";
import { symlinkSync, mkdirSync } from "node:fs";
import { tempDir, initRepo, writeTree } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import {
  createResolver, buildImportGraph, findChain, parseImports, loadTypeScript,
} from "../../plugins/webrig/scripts/lib/imports.mjs";
import { runInvariants, commandFailureReason } from "../../plugins/webrig/scripts/invariants.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";

// Secret-shaped values are built by concatenation; no test file holds a literal secret.
const CONN = "Account" + "Key=" + "abcdefgh12345678";
const ENV = "." + "env";
const IGNORE = { ".gitignore": "node_modules/\n" };

/** A workspace of temp git repos: repos is { id: files }; extra profile keys merge in. */
function workspace(t, repos, extra = {}) {
  const ws = tempDir("wr-inv-", t);
  const entries = [];
  for (const [id, files] of Object.entries(repos)) {
    if (files !== null) initRepo(join(ws, id), { ...IGNORE, ...files });
    entries.push({ id, path: `../${id}`, tiers: ["api"] });
  }
  const first = Object.keys(repos)[0];
  const profile = { schemaVersion: 1, workspaceRoot: "..", repos: entries, invariants: [], forbidden: [], planned: [],
    secrets: { files: [] }, ...extra };
  return openWorkspace(join(ws, first, ".claude", "webrig.json"), profile);
}

const run = (ws, invariants = [], forbidden = []) =>
  runInvariants(ws, { invariants, forbidden }).filter((r) => r.id !== "runner.no-typescript");
const byId = (results, id) => results.filter((r) => r.id === id);
/** The tag a not-checked reason starts with, such as "Target missing"; the rest of the reason is a sentence. */
const tag = (r) => /^([A-Z][a-z]+(?: [a-z]+)?):/.exec(r.reason)?.[1] ?? r.reason;

// ---------------------------------------------------------------- import-ban

const REDIS_BAN = { id: "redis-iface", source: "D17", kind: "import-ban", module: "redis",
  allowedIn: ["api:src/shared/redis-store.ts"] };

test("import-ban: a direct import outside allowedIn fails at its line; the allowed file and a look-alike pass", (t) => {
  const ws = workspace(t, { api: {
    "src/shared/redis-store.ts": "import { createClient } from \"redis\";\n",
    "src/a.ts": "// cache\nimport { createClient } from \"redis/sub\";\nexport const a = 1;\n",
    "src/b.ts": "import x from \"redis-mock\";\n",
  } });
  const res = byId(run(ws, [REDIS_BAN]), "invariant.redis-iface");
  assert.equal(res.length, 1, JSON.stringify(res));
  assert.deepEqual(
    { status: res[0].status, repo: res[0].repo, file: res[0].file, line: res[0].line, evidence: res[0].evidence },
    { status: "FAIL", repo: "api", file: "src/a.ts", line: 2, evidence: "import { createClient } from \"redis/sub\";" });
});

test("import-ban: no violation gives one location-less PASS", (t) => {
  const ws = workspace(t, { api: { "src/shared/redis-store.ts": "import \"redis\";\n", "src/a.ts": "export {};\n" } });
  const res = byId(run(ws, [REDIS_BAN]), "invariant.redis-iface");
  assert.deepEqual(res.map((r) => [r.status, r.file, r.line]), [["PASS", null, null]]);
});

test("a scan state passed in is the one the invariants read", (t) => {
  const ws = workspace(t, { api: { "src/shared/redis-store.ts": "import \"redis\";\n", "src/a.ts": "import \"redis\";\n" } });
  const st = scanState(ws);
  const read = [];
  const shared = { ...st, filesOf: (repo) => { read.push(repo.id); return st.filesOf(repo); } };
  const res = byId(runInvariants(ws, { invariants: [REDIS_BAN], forbidden: [] }, shared), "invariant.redis-iface");
  assert.deepEqual(res.map((r) => [r.status, r.file]), [["FAIL", "src/a.ts"]]);
  assert.ok(read.includes("api"));
});

test("import-ban: an allowedIn matching no file is target missing, never PASS", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "export {};\n" } });
  const res = byId(run(ws, [REDIS_BAN]), "invariant.redis-iface");
  assert.deepEqual(res.map((r) => [r.status, tag(r)]), [["UNVERIFIED", "Target missing"]]);
});

test("import-ban: a module given as repoId:path matches resolved imports of it", (t) => {
  const inv = { id: "store-only", source: "D18", kind: "import-ban", module: "api:src/store/db.ts", allowedIn: ["api:src/store/**"] };
  const ws = workspace(t, { api: {
    "src/store/db.ts": "export const db = 1;\n",
    "src/store/b.ts": "import { db } from \"./db\";\n",
    "src/web/a.ts": "import { db } from \"../store/db.js\";\n",
  } });
  const res = byId(run(ws, [inv]), "invariant.store-only");
  assert.deepEqual(res.map((r) => [r.status, r.file, r.line]), [["FAIL", "src/web/a.ts", 1]]);
});

// ---------------------------------------------------------------- call-ban

const CALL_BAN = { id: "no-host-on-request", source: "D20", kind: "call-ban",
  client: "api:src/bc/host-client.ts", bannedIn: ["api:src/modules/**"] };

test("call-ban: a two-hop re-export chain fails with the chain as evidence", (t) => {
  const ws = workspace(t, { api: {
    "src/bc/host-client.ts": "export const host = 1;\n",
    "src/lib/reexport.ts": "export * from \"../bc/host-client\";\n",
    "src/modules/a.ts": "import { x } from \"./none\";\nimport { host } from \"../lib/reexport\";\n",
    "src/modules/b.ts": "export const b = 1;\n",
  } });
  const res = byId(run(ws, [CALL_BAN]), "invariant.no-host-on-request");
  assert.equal(res.length, 1, JSON.stringify(res));
  assert.equal(res[0].status, "FAIL");
  assert.equal(res[0].file, "src/modules/a.ts");
  assert.equal(res[0].line, 2);
  assert.equal(res[0].evidence, "src/modules/a.ts -> src/lib/reexport.ts");
});

test("call-ban: no banned file reaching the client gives PASS", (t) => {
  const ws = workspace(t, { api: { "src/bc/host-client.ts": "export {};\n", "src/modules/a.ts": "export {};\n",
    "src/other.ts": "import \"./bc/host-client\";\n" } });
  assert.deepEqual(byId(run(ws, [CALL_BAN]), "invariant.no-host-on-request").map((r) => r.status), ["PASS"]);
});

test("call-ban: a missing client is target missing; under planned it is planned", (t) => {
  const ws = workspace(t, { api: { "src/modules/a.ts": "export {};\n" } });
  assert.deepEqual(byId(run(ws, [CALL_BAN]), "invariant.no-host-on-request").map((r) => [r.status, tag(r)]),
    [["UNVERIFIED", "Target missing"]]);
  ws.profile.planned = ["api:src/bc/**"];
  assert.deepEqual(byId(run(ws, [CALL_BAN]), "invariant.no-host-on-request").map((r) => [r.status, tag(r)]),
    [["UNVERIFIED", "Planned"]]);
});

test("call-ban: a chain into another repo through tsconfig paths names repoId:path", (t) => {
  const inv = { ...CALL_BAN, bannedIn: ["web:src/**"] };
  const ws = workspace(t, {
    web: {
      "tsconfig.json": "{ /* aliases */ \"compilerOptions\": { \"baseUrl\": \".\", \"paths\": { \"@api/*\": [\"../api/src/*\"] } } }\n",
      "src/page.ts": "import { host } from \"@api/lib/reexport\";\n",
    },
    api: {
      "src/bc/host-client.ts": "export const host = 1;\n",
      "src/lib/reexport.ts": "export * from \"../bc/host-client\";\n",
    },
  });
  const res = byId(run(ws, [inv]), "invariant.no-host-on-request");
  assert.equal(res.length, 1, JSON.stringify(res));
  assert.equal(res[0].repo, "web");
  assert.equal(res[0].evidence, "web:src/page.ts -> api:src/lib/reexport.ts");
});

// ---------------------------------------------------------------- pattern-ban and forbidden

test("pattern-ban: every match in scope fails with its line; exceptIn excludes a file", (t) => {
  const inv = { id: "no-mock", source: "R4", kind: "pattern-ban", pattern: "mockData", in: ["api"], exceptIn: ["api:src/test/**"] };
  const ws = workspace(t, { api: {
    "src/a.ts": "const v = 1;\nconst m = mockData;\n",
    "src/test/a.ts": "const m = mockData;\n",
  } });
  const res = byId(run(ws, [inv]), "invariant.no-mock");
  assert.deepEqual(res.map((r) => [r.status, r.file, r.line, r.evidence]), [["FAIL", "src/a.ts", 2, "const m = mockData;"]]);
});

test("forbidden: evidence holding a secret is redacted; the id is forbidden.<id>", (t) => {
  const f = { id: "no-conn", rule: "No storage keys in code.", pattern: "Account" + "Key", in: ["api:src/**"] };
  const ws = workspace(t, { api: { "src/a.ts": "const c = \"" + CONN + "\";\n" } });
  const res = byId(run(ws, [], [f]), "forbidden.no-conn");
  assert.equal(res.length, 1);
  assert.equal(res[0].status, "FAIL");
  assert.equal(res[0].line, 1);
  assert.ok(!res[0].evidence.includes("abcdefgh12345678"), res[0].evidence);
  assert.match(res[0].evidence, /\[redacted\]/);
});

test("secret files are never read, by default name or by profile secrets.files", (t) => {
  const f = { id: "no-conn", rule: "No storage keys in code.", pattern: "Account" + "Key", in: ["api:**"] };
  const ws = workspace(t, { api: { [ENV]: CONN + "\n", "config/keys.ts": "const c = \"" + CONN + "\";\n" } },
    { secrets: { files: ["api/config/keys.ts"] } });
  assert.deepEqual(byId(run(ws, [], [f]), "forbidden.no-conn").map((r) => r.status), ["PASS"]);
});

test("invalid rules each give one profile.missing-key; valid rules still run", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "const m = mockData;\n" } });
  const invariants = [
    { id: "bad-re", source: "R1", kind: "pattern-ban", pattern: "([", in: ["api"] },
    { id: "no-mock", source: "R4", kind: "pattern-ban", pattern: "mockData", in: ["api"] },
    { id: "no-module", source: "R5", kind: "import-ban", module: 5, allowedIn: [] },
  ];
  const forbidden = [{ rule: "x", pattern: "y", in: ["api"] }];
  const res = run(ws, invariants, forbidden);
  const missing = byId(res, "profile.missing-key");
  assert.equal(missing.length, 3, JSON.stringify(missing));
  assert.ok(missing.every((r) => r.status === "UNVERIFIED" && r.file === null && r.line === null));
  assert.ok(missing.some((r) => /invariants\[0\]\.pattern/.test(r.reason)));
  assert.ok(missing.some((r) => /invariants\[2\]\.module/.test(r.reason)));
  assert.ok(missing.some((r) => /forbidden\[0\]\.id/.test(r.reason)));
  assert.deepEqual(byId(res, "invariant.no-mock").map((r) => r.status), ["FAIL"]);
});

test("an invariant without source still runs and adds one profile.missing-key", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "import \"redis\";\n" } });
  const { source, ...noSource } = REDIS_BAN;
  const res = run(ws, [{ ...noSource, allowedIn: [] }]);
  assert.deepEqual(byId(res, "invariant.redis-iface").map((r) => [r.status, r.file]), [["FAIL", "src/a.ts"]]);
  const missing = byId(res, "profile.missing-key");
  assert.equal(missing.length, 1);
  assert.equal(missing[0].status, "UNVERIFIED");
  assert.equal(missing[0].file, null);
  assert.match(missing[0].reason, /invariants\[0\]\.source/);
});

test("a rule that is not checked gets no second, advisory source note", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "export {};\n" } });
  const res = run(ws, [{ id: "bad", kind: "pattern-ban", pattern: "([", in: ["api"] }]);
  const missing = byId(res, "profile.missing-key");
  assert.equal(missing.length, 1, JSON.stringify(missing));
  assert.match(missing[0].reason, /invariants\[0\]\.pattern/);
  assert.deepEqual(byId(res, "invariant.bad"), []);
});

test("a module or client naming an unknown repo is profile.missing-key, not PASS", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "export {};\n" } });
  const res = run(ws, [
    { id: "m", source: "D1", kind: "import-ban", module: "web:src/db.ts", allowedIn: [] },
    { id: "c", source: "D2", kind: "call-ban", client: "web:src/host.ts", bannedIn: ["api:src/**"] },
  ]);
  assert.deepEqual(byId(res, "invariant.m"), []);
  assert.deepEqual(byId(res, "invariant.c"), []);
  assert.equal(byId(res, "profile.missing-key").length, 2);
});

// ---------------------------------------------------------------- command and call-budget

test("command: exit 0 is PASS; exit 1 is FAIL with the last stderr line; a missing repo is UNVERIFIED", (t) => {
  const ws = workspace(t, { api: { "a.txt": "x\n" }, gone: null });
  const node = JSON.stringify(process.execPath);
  const invariants = [
    { id: "ok", source: "D1", kind: "command", repo: "api", command: `${node} -e "process.exit(0)"` },
    { id: "bad", source: "D2", kind: "command", repo: "api",
      command: `${node} -e "console.error('first'); console.error('boom ${CONN}'); process.exit(1)"` },
    { id: "nowhere", source: "D3", kind: "command", repo: "gone", command: `${node} -e "process.exit(0)" ${CONN}` },
  ];
  const res = run(ws, invariants);
  assert.deepEqual(byId(res, "invariant.ok").map((r) => [r.status, r.repo]), [["PASS", "api"]]);
  const bad = byId(res, "invariant.bad");
  assert.equal(bad[0].status, "FAIL");
  assert.equal(bad[0].reason, "boom [redacted]");
  const nowhere = byId(res, "invariant.nowhere")[0];
  assert.equal(nowhere.status, "UNVERIFIED");
  assert.ok(!nowhere.evidence.includes("abcdefgh12345678"), nowhere.evidence);
});

test("command: a timeout says so ahead of any output line", () => {
  const reason = commandFailureReason({ status: null, error: Object.assign(new Error("t"), { code: "ETIMEDOUT" }),
    stdout: "", stderr: "partial output\n" });
  assert.match(reason, /^The command timed out/);
  assert.match(reason, /partial output/);
  assert.equal(commandFailureReason({ status: 1, stdout: "out\n", stderr: "a\n\nlast\n" }), "last");
  assert.equal(commandFailureReason({ status: 1, stdout: "only out\n", stderr: "" }), "only out");
});

test("call-budget: with a command it runs it; with command null it needs review; review is not emitted", (t) => {
  const ws = workspace(t, { api: { "a.txt": "x\n" } });
  const node = JSON.stringify(process.execPath);
  const res = run(ws, [
    { id: "budget", source: "D9", kind: "call-budget", plane: "host", perRequest: 0, command: `${node} -e "process.exit(0)"` },
    { id: "judged", source: "D9", kind: "call-budget", plane: "host", perRequest: 0, command: null },
    { id: "rule", source: "D10", kind: "review", rule: "Headers only select." },
  ]);
  assert.deepEqual(byId(res, "invariant.budget").map((r) => r.status), ["PASS"]);
  assert.deepEqual(byId(res, "invariant.judged").map((r) => [r.status, tag(r)]), [["UNVERIFIED", "Needs review"]]);
  assert.deepEqual(byId(res, "invariant.rule"), []);
});

// ---------------------------------------------------------------- repos and TypeScript

test("a profiled repo that does not exist contributes nothing; runner.no-typescript names repos without it", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "import \"redis\";\n" }, gone: null });
  const res = runInvariants(ws, { invariants: [{ ...REDIS_BAN, allowedIn: [] }], forbidden: [] });
  const nots = byId(res, "runner.no-typescript");
  assert.equal(nots.length, 1);
  assert.equal(nots[0].status, "UNVERIFIED");
  assert.match(nots[0].reason, /\bapi\b/);
  assert.doesNotMatch(nots[0].reason, /\bgone\b/);
  assert.deepEqual(byId(res, "invariant.redis-iface").map((r) => [r.status, r.repo, r.file]), [["FAIL", "api", "src/a.ts"]]);
});

// ---------------------------------------------------------------- fallback resolver and graph

test("fallback resolver: tsconfig paths, extension probing, .js to .ts, index, packages", (t) => {
  const root = tempDir("wr-res-", t);
  writeTree(root, {
    "tsconfig.json": "{\n  // comment\n  \"compilerOptions\": { \"paths\": { \"@/*\": [\"src/*\"] }, },\n}\n",
    "src/lib/x.ts": "", "src/lib/dir/index.ts": "", "src/a.ts": "", "src/c.cjs": "", "src/x.js": "",
  });
  const r = createResolver(root, null);
  const from = join(root, "src", "a.ts");
  assert.deepEqual(r("@/lib/x", from), { kind: "file", path: join(root, "src", "lib", "x.ts") });
  assert.deepEqual(r("./lib/x.js", from), { kind: "file", path: join(root, "src", "lib", "x.ts") });
  assert.deepEqual(r("./lib/dir", from), { kind: "file", path: join(root, "src", "lib", "dir", "index.ts") });
  assert.deepEqual(r("./x", from), { kind: "file", path: join(root, "src", "x.js") });
  assert.deepEqual(r("./nope", from), { kind: "unresolved" });
  assert.deepEqual(r("@scope/pkg/sub", from), { kind: "package", name: "@scope/pkg" });
  assert.deepEqual(r("redis/sub", from), { kind: "package", name: "redis" });
});

test("graph: CommonJS require is an edge, and findChain walks it", (t) => {
  const root = tempDir("wr-graph-", t);
  writeTree(root, { "a.cjs": "const x = require(\"./x\");\n", "x.js": "module.exports = require(\"./y.js\");\n", "y.js": "" });
  const files = ["a.cjs", "x.js", "y.js"];
  const graph = buildImportGraph(root, files, null);
  assert.deepEqual(graph.get(join(root, "a.cjs")).map((e) => [e.specifier, e.target.path]), [["./x", join(root, "x.js")]]);
  const chain = findChain(graph, join(root, "a.cjs"), (tg) => tg.kind === "file" && tg.path === join(root, "y.js"));
  assert.deepEqual(chain, [join(root, "a.cjs"), join(root, "x.js")]);
  assert.equal(findChain(graph, join(root, "y.js"), () => false), null);
});

test("parseImports without TypeScript is the text parser", () => {
  assert.deepEqual(parseImports("import a from \"a\";\nconst b = require('b');\n", null), ["a", "b"]);
});

// ---------------------------------------------------------------- with TypeScript (skipped when absent)

/** A typescript package directory: from the repository root, or WEBRIG_TEST_TYPESCRIPT_DIR. */
function typescriptDir() {
  if (process.env.WEBRIG_TEST_TYPESCRIPT_DIR) return process.env.WEBRIG_TEST_TYPESCRIPT_DIR;
  try {
    const pkg = createRequire(join(process.cwd(), "package.json")).resolve("typescript/package.json");
    return join(pkg, "..");
  } catch {
    return null;
  }
}

test("with TypeScript the scanner gives the same results", { skip: typescriptDir() ? false : "typescript is not installed" }, (t) => {
  const files = {
    "tsconfig.json": "{ \"compilerOptions\": { \"baseUrl\": \".\", \"paths\": { \"@/*\": [\"src/*\"] } } }\n",
    "src/bc/host-client.ts": "export const host = 1;\n",
    "src/lib/reexport.ts": "export * from \"@/bc/host-client\";\n",
    "src/modules/a.ts": "import { x } from \"./none\";\nimport { host } from \"../lib/reexport\";\n",
    "src/modules/c.ts": "import { createClient } from \"redis/sub\";\n",
  };
  const plain = workspace(t, { api: files });
  const typed = workspace(t, { api: files });
  mkdirSync(join(typed.repos[0].root, "node_modules"), { recursive: true });
  symlinkSync(typescriptDir(), join(typed.repos[0].root, "node_modules", "typescript"), "junction");
  assert.ok(loadTypeScript(typed.repos[0].root), "typescript loads from the repo");
  const invariants = [CALL_BAN, { ...REDIS_BAN, allowedIn: [] }];
  const strip = (rs) => rs.map(({ id, status, reason, repo, file, line, evidence }) => ({ id, status, reason, repo, file, line, evidence }));
  const a = runInvariants(plain, { invariants, forbidden: [] });
  const b = runInvariants(typed, { invariants, forbidden: [] });
  assert.equal(byId(a, "runner.no-typescript").length, 1);
  assert.equal(byId(b, "runner.no-typescript").length, 0);
  assert.deepEqual(strip(b), strip(a.filter((r) => r.id !== "runner.no-typescript")));
  assert.equal(byId(b, "invariant.no-host-on-request")[0].evidence, "src/modules/a.ts -> src/lib/reexport.ts");
});

// ---------------------------------------------------------------- scopes that match nothing

test("call-ban: a bannedIn that matches no file is target missing, never PASS", (t) => {
  const ws = workspace(t, { api: { "src/bc/host-client.ts": "export const host = 1;\n", "src/other.ts": "export {};\n" } });
  const res = byId(run(ws, [CALL_BAN]), "invariant.no-host-on-request");
  assert.deepEqual(res.map((r) => [r.status, tag(r), r.evidence]),
    [["UNVERIFIED", "Target missing", "api:src/modules/**"]]);
});

test("call-ban: an empty bannedIn is target missing, never left out of the report", (t) => {
  const ws = workspace(t, { api: { "src/bc/host-client.ts": "export const host = 1;\n", "src/a.ts": "import \"./bc/host-client\";\n" } });
  const res = byId(run(ws, [{ ...CALL_BAN, bannedIn: [] }]), "invariant.no-host-on-request");
  assert.deepEqual(res.map((r) => [r.status, r.reason]), [["UNVERIFIED",
    "Target missing: invariant no-host-on-request (D20) bans the client nowhere, so it is not checked; list where it is banned."]]);
});

test("pattern-ban: an in ref naming a profiled repo that was not found says so", (t) => {
  const inv = { id: "no-mock", source: "R4", kind: "pattern-ban", pattern: "mockData", in: ["web:src/**"] };
  const ws = workspace(t, { api: { "src/a.ts": "const m = mockData;\n" }, web: null });
  const res = byId(run(ws, [inv]), "invariant.no-mock");
  assert.deepEqual(res.map((r) => [r.status, r.repo, r.evidence, r.reason]), [["UNVERIFIED", "web", "web:src/**",
    "Target missing: invariant no-mock (R4) names repo web, which was not found, so it is not checked; pass --repo web=<path> or correct the rule."]]);
});

test("forbidden: an in naming a tier no repo holds is tier missing, never PASS", (t) => {
  const f = { id: "no-dyn", rule: "The browser never calls Dynamics.", pattern: "dynamics[.]com", in: ["spa"] };
  const ws = workspace(t, { api: { "src/a.ts": "const u = \"https://x.dynamics.com\";\n" } });
  const res = byId(run(ws, [], [f]), "forbidden.no-dyn");
  assert.deepEqual(res.map((r) => [r.status, tag(r), r.evidence]), [["UNVERIFIED", "Tier missing", "spa"]]);
  assert.equal(res[0].reason, "Tier missing: no profiled repo holds tier spa, so forbidden rule no-dyn is not checked there; add the tier to a repo in the profile or correct the rule.");
});

test("pattern-ban: an in ref that matches no file is target missing; under planned it is planned", (t) => {
  const inv = { id: "no-mock", source: "R4", kind: "pattern-ban", pattern: "mockData", in: ["api:src/later/**"] };
  const ws = workspace(t, { api: { "src/a.ts": "const m = mockData;\n" } });
  assert.deepEqual(byId(run(ws, [inv]), "invariant.no-mock").map((r) => [r.status, tag(r)]), [["UNVERIFIED", "Target missing"]]);
  ws.profile.planned = ["api:src/later/**"];
  assert.deepEqual(byId(run(ws, [inv]), "invariant.no-mock").map((r) => [r.status, tag(r)]), [["UNVERIFIED", "Planned"]]);
});

test("runner.no-typescript names only repos that hold JavaScript or TypeScript", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "export {};\n" }, docs: { "README.md": "# Docs\n" }, tool: { "package.json": "{}\n" } });
  const nots = byId(runInvariants(ws, { invariants: [], forbidden: [] }), "runner.no-typescript");
  assert.equal(nots.length, 1);
  assert.match(nots[0].reason, /in api, tool,/);
  assert.doesNotMatch(nots[0].reason, /\bdocs\b/);
});
