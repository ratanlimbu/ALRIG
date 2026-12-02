import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { MODULES, runChecks } from "../../plugins/webrig/scripts/checks/index.mjs";
import * as S5 from "../../plugins/webrig/scripts/checks/s5-shared.mjs";
import { toJson, toSarif } from "../../plugins/webrig/scripts/lib/output.mjs";
import { assignFingerprints } from "../../plugins/webrig/scripts/lib/fingerprint.mjs";

const { run } = S5;

const PASSING = 'node -e "process.exit(0)"';
const FAILING = 'node -e "process.exit(1)"';
const SHARED = { interface: "api:src/shared-state/store.ts", backends: ["memory", "redis"], contractTests: "api:src/shared-state/store.test.ts" };
const API = {
  "src/shared-state/store.ts": "export interface Store { get(k: string): string | null; }\n",
  "src/shared-state/redis-store.ts": 'import Redis from "ioredis";\nexport const client = new Redis();\n',
  "src/shared-state/store.test.ts": "export {};\n",
  "src/modules/a.ts": 'import Redis from "ioredis";\nexport const r = new Redis();\n',
};

/** One repo "api" (tier api, or `tiers`), shape integration; `api` replaces files (null drops one). */
function ctxOf(t, { api = {}, shared = {}, commands = { api: { test: PASSING } }, tiers = ["api"] } = {}) {
  const dir = tempDir("wr-s5-", t);
  const files = Object.fromEntries(Object.entries({ ...API, ...api }).filter(([, v]) => v !== null));
  initRepo(join(dir, "api"), files);
  const p = { schemaVersion: 1, shape: "integration", repos: [{ id: "api", path: "../api", tiers }],
    sharedState: { ...SHARED, ...shared }, commands };
  const ws = openWorkspace(join(dir, "api", ".claude", "webrig.json"), p);
  return { ws, st: scanState(ws), paired: () => true };
}

const of = (results, id) => results.filter((r) => r.id === id);
const brief = (r) => [r.id, r.status, r.repo, r.file, r.line];

test("S5 is registered, and declares the interface and contract-test parts on api or worker", () => {
  assert.ok(MODULES.includes(S5));
  assert.deepEqual(S5.CHECK, { id: "S5", parts: [
    { id: "S5.interface", tiers: ["api|worker"], diffOnly: false },
    { id: "S5.contract-tests", tiers: ["api|worker"], diffOnly: false },
  ] });
  assert.deepEqual(S5.BACKEND_PACKAGES, {
    redis: ["redis", "ioredis", "@redis/client"], cosmos: ["@azure/cosmos"], "table-storage": ["@azure/data-tables"],
    postgres: ["pg", "postgres"], sql: ["mssql", "tedious"], mongodb: ["mongodb"], memory: [],
  });
});

test("a backend import outside the interface directory is a FAIL at the import; inside it gives nothing", (t) => {
  const results = of(run(ctxOf(t)), "S5.interface");
  assert.deepEqual(results.map(brief), [["S5.interface", "FAIL", "api", "src/modules/a.ts", 1]]);
  assert.equal(results[0].match, "ioredis");
  assert.equal(results[0].evidence, 'import Redis from "ioredis";');
  assert.equal(results[0].reason, "Shared-state backend ioredis is imported outside the shared-state interface; use the interface instead.");
});

test("an import only inside the interface directory passes with one location-less PASS", (t) => {
  const results = of(run(ctxOf(t, { api: { "src/modules/a.ts": "export const a = 1;\n" } })), "S5.interface");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line]), [["PASS", null, null]]);
  assert.ok(results[0].match);
});

test("a subpath import and a require both name the package", (t) => {
  const src = 'import { x } from "@azure/cosmos/lib/x";\nconst pg = require("pg");\nexport { x, pg };\n';
  const results = of(run(ctxOf(t, { api: { "src/modules/a.ts": src }, shared: { backends: ["cosmos", "postgres"] } })), "S5.interface");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [["FAIL", 1, "@azure/cosmos"], ["FAIL", 2, "pg"]]);
});

test("only the profiled backends' packages are forbidden", (t) => {
  const results = of(run(ctxOf(t, { shared: { backends: ["postgres"] } })), "S5.interface");
  assert.deepEqual(results.map((r) => r.status), ["PASS"]);
});

test("a memory backend forbids nothing and passes when files were examined", (t) => {
  const results = of(run(ctxOf(t, { shared: { backends: ["memory"] } })), "S5.interface");
  assert.deepEqual(results.map((r) => [r.status, r.file]), [["PASS", null]]);
});

test("an unknown backend is UNVERIFIED (needs spec), naming it; known backends are still checked", (t) => {
  const results = of(run(ctxOf(t, { shared: { backends: ["etcd", "redis"] } })), "S5.interface");
  assert.deepEqual(results.map((r) => [r.status, r.file]), [["UNVERIFIED", null], ["FAIL", "src/modules/a.ts"]]);
  assert.match(results[0].reason, /^UNVERIFIED \(needs spec\): sharedState\.backends names etcd/);
  assert.equal(results[0].match, "sharedState.backends");
});

test("sharedState.interface null, or no backends, is UNVERIFIED (needs spec) naming the key", (t) => {
  const none = of(run(ctxOf(t, { shared: { interface: null } })), "S5.interface");
  assert.deepEqual(none.map((r) => [r.status, r.match, r.file]), [["UNVERIFIED", "sharedState.interface", null]]);
  assert.match(none[0].reason, /^UNVERIFIED \(needs spec\): sharedState\.interface/);
  const nb = of(run(ctxOf(t, { shared: { backends: [] } })), "S5.interface");
  assert.deepEqual(nb.map((r) => [r.status, r.match]), [["UNVERIFIED", "sharedState.backends"]]);
});

test("an interface ref to a missing repo or file is UNVERIFIED (needs spec)", (t) => {
  const repo = of(run(ctxOf(t, { shared: { interface: "web:src/store.ts" } })), "S5.interface");
  assert.deepEqual(repo.map((r) => [r.status, r.match]), [["UNVERIFIED", "sharedState.interface"]]);
  const file = of(run(ctxOf(t, { shared: { interface: "api:src/gone/store.ts" } })), "S5.interface");
  assert.deepEqual(file.map((r) => [r.status, r.match]), [["UNVERIFIED", "sharedState.interface"]]);
});

test("a folder ref allows that folder and what is beneath it; a sibling folder is outside", (t) => {
  const api = { "src/shared-state/redis/deep.ts": 'import Redis from "ioredis";\nexport { Redis };\n',
    "src/shared-state-extra/x.ts": 'import Redis from "ioredis";\nexport { Redis };\n', "src/modules/a.ts": null };
  const results = of(run(ctxOf(t, { api, shared: { interface: "api:src/shared-state" } })), "S5.interface");
  assert.deepEqual(results.map(brief), [["S5.interface", "FAIL", "api", "src/shared-state-extra/x.ts", 1]]);
});

test("the interface directory is the interface file's directory, also for a module named without its extension", (t) => {
  const api = { "src/shared-state/sub/deep.ts": 'import Redis from "ioredis";\nexport { Redis };\n', "src/modules/a.ts": null };
  const results = of(run(ctxOf(t, { api, shared: { interface: "api:src/shared-state/store" } })), "S5.interface");
  assert.deepEqual(results.map((r) => r.status), ["PASS"]);
});

test("an interface at the repo root, or a ref starting with a wildcard, is one UNVERIFIED (needs spec), with no FAIL and no PASS for that repo", (t) => {
  for (const iface of ["api:store.ts", "api:**/store.ts", "api:*"]) {
    const api = { "store.ts": "export interface Store {}\n" };
    const results = of(run(ctxOf(t, { api, shared: { interface: iface } })), "S5.interface");
    assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match]), [["UNVERIFIED", null, null, "sharedState.interface"]], iface);
    assert.equal(results[0].reason, `UNVERIFIED (needs spec): sharedState.interface ${iface} resolves to the repo root, so imports inside the interface `
      + "cannot be told from imports outside it; point it at the interface's own folder or file, below the repo root.");
  }
});

test("with an interface at the repo root, another repo is still checked", (t) => {
  const dir = tempDir("wr-s5-r-", t);
  initRepo(join(dir, "api"), { "store.ts": "export {};\n", "src/a.ts": 'import Redis from "ioredis";\nexport { Redis };\n' });
  initRepo(join(dir, "worker"), { "src/b.ts": 'import Redis from "ioredis";\nexport { Redis };\n' });
  const p = { schemaVersion: 1, shape: "integration",
    repos: [{ id: "api", path: "../api", tiers: ["api"] }, { id: "worker", path: "../worker", tiers: ["worker"] }],
    sharedState: { ...SHARED, interface: "api:store.ts" }, commands: { api: { test: PASSING } } };
  const ws = openWorkspace(join(dir, "api", ".claude", "webrig.json"), p);
  const results = of(run({ ws, st: scanState(ws), paired: () => true }), "S5.interface");
  assert.deepEqual(results.map(brief), [["S5.interface", "UNVERIFIED", null, null, null], ["S5.interface", "FAIL", "worker", "src/b.ts", 1]]);
});

test("S5 reads imports from the graph and never parses Shapes", (t) => {
  const ctx = ctxOf(t);
  const parsed = [];
  const counted = { ...ctx, st: scanState(ctx.ws, { parse: (text, ts, file) => { parsed.push(file); return null; } }) };
  assert.deepEqual(of(run(counted), "S5.interface").map(brief), [["S5.interface", "FAIL", "api", "src/modules/a.ts", 1]]);
  assert.deepEqual(parsed, []);
});

test("a worker repo is scanned too, and an import in another repo is outside the interface", (t) => {
  const dir = tempDir("wr-s5-w-", t);
  initRepo(join(dir, "api"), { "src/shared-state/store.ts": "export {};\n", "src/shared-state/store.test.ts": "export {};\n" });
  initRepo(join(dir, "worker"), { "src/shared-state/redis-store.ts": 'import Redis from "ioredis";\nexport { Redis };\n' });
  const p = { schemaVersion: 1, shape: "integration",
    repos: [{ id: "api", path: "../api", tiers: ["api"] }, { id: "worker", path: "../worker", tiers: ["worker"] }],
    sharedState: SHARED, commands: { api: { test: PASSING } } };
  const ws = openWorkspace(join(dir, "api", ".claude", "webrig.json"), p);
  const results = of(run({ ws, st: scanState(ws), paired: () => true }), "S5.interface");
  assert.deepEqual(results.map(brief), [["S5.interface", "FAIL", "worker", "src/shared-state/redis-store.ts", 1]]);
});

test("a repo with only the worker tier is read as well", (t) => {
  const results = of(run(ctxOf(t, { tiers: ["worker"] })), "S5.interface");
  assert.deepEqual(results.map(brief), [["S5.interface", "FAIL", "api", "src/modules/a.ts", 1]]);
});

test("a passing contract-tests command gives one location-less PASS", (t) => {
  const results = of(run(ctxOf(t)), "S5.contract-tests");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match]), [["PASS", null, null, "api:src/shared-state/store.test.ts"]]);
});

test("a failing contract-tests command is a FAIL at the ref, with the command's reason", (t) => {
  const results = of(run(ctxOf(t, { commands: { api: { test: FAILING } } })), "S5.contract-tests");
  assert.deepEqual(results.map(brief), [["S5.contract-tests", "FAIL", "api", "src/shared-state/store.test.ts", null]]);
  assert.equal(results[0].match, "api:src/shared-state/store.test.ts");
  assert.equal(results[0].reason, "Contract tests failed: The command exits 1; fix the failing tests and run again.");
});

test("the test path is appended to the command as written in the ref", (t) => {
  const glob = "src/shared-state/**/*.test.ts";
  const cmd = `node -e "process.exit(process.argv[1] === '${glob}' ? 0 : 1)"`;
  const ok = of(run(ctxOf(t, { commands: { api: { test: cmd } }, shared: { contractTests: `api:${glob}` } })), "S5.contract-tests");
  assert.deepEqual(ok.map((r) => r.status), ["PASS"]);
  const bad = of(run(ctxOf(t, { commands: { api: { test: cmd } } })), "S5.contract-tests");
  assert.deepEqual(bad.map((r) => r.status), ["FAIL"]);
});

test("a failing command's output is redacted", (t) => {
  const key = "abcdefghijkl" + "mnopqrstuvwx1234567890";
  const cmd = `node -e "console.error('failed ${"Account" + "Key=" + key}'); process.exit(1)"`;
  const results = of(run(ctxOf(t, { commands: { api: { test: cmd } } })), "S5.contract-tests");
  assert.equal(results[0].status, "FAIL");
  assert.ok(!results[0].reason.includes(key));
  assert.match(results[0].reason, /\[redacted\]/);
});

test("a failing command's backend URL keeps scheme and host, and its password reaches neither JSON nor SARIF", (t) => {
  const password = "s3cr" + "etpw";
  const url = "redis://user:" + password + "@cache.contoso.example:6379";
  const cmd = `node -e "console.error('connect ECONNREFUSED ${url}'); process.exit(1)"`;
  const results = assignFingerprints(of(run(ctxOf(t, { commands: { api: { test: cmd } } })), "S5.contract-tests"));
  assert.equal(results[0].reason, "Contract tests failed: connect ECONNREFUSED redis://[redacted]@cache.contoso.example:6379; fix the failing tests and run again.");
  for (const text of [toJson({ mode: "audit", bases: {}, results }), toSarif({ results, profileRel: ".claude/webrig.json" })]) {
    assert.ok(!text.includes(password));
  }
});

test("a missing commands.<repo>.test or contractTests is UNVERIFIED (needs spec) naming the key", (t) => {
  const noCmd = of(run(ctxOf(t, { commands: {} })), "S5.contract-tests");
  assert.deepEqual(noCmd.map((r) => [r.status, r.match, r.file]), [["UNVERIFIED", "commands.api.test", null]]);
  assert.match(noCmd[0].reason, /^UNVERIFIED \(needs spec\): commands\.api\.test/);
  const noTests = of(run(ctxOf(t, { shared: { contractTests: null } })), "S5.contract-tests");
  assert.deepEqual(noTests.map((r) => [r.status, r.match]), [["UNVERIFIED", "sharedState.contractTests"]]);
  const noRepo = of(run(ctxOf(t, { shared: { contractTests: "web:src/x.test.ts" } })), "S5.contract-tests");
  assert.deepEqual(noRepo.map((r) => [r.status, r.match]), [["UNVERIFIED", "sharedState.contractTests"]]);
});

test("through the registry, S5 gives both built parts and skips none that are built", (t) => {
  const out = runChecks(ctxOf(t), { checks: ["S5"] });
  assert.deepEqual(out.results.map((r) => [r.id, r.status]), [["S5.interface", "FAIL"], ["S5.contract-tests", "PASS"]]);
});
