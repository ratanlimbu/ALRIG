import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createRequire } from "node:module";
import { mkdirSync, symlinkSync } from "node:fs";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { MODULES, runChecks } from "../../plugins/webrig/scripts/checks/index.mjs";
import * as S4 from "../../plugins/webrig/scripts/checks/s4-identity.mjs";

const { run } = S4;

const IDENTITY = {
  isolationKey: ["tenant", "company"],
  isolationIdentifiers: { tenant: ["tenantId"], company: ["companyId"] },
  keyedCalls: [{ module: "api:src/store.ts", methods: ["get", "set"], keyArg: 0 }],
  bindingPath: ["api:src/auth/binding/**"],
};
const seats = (call, params = "tenantId, companyId") => `import * as store from "../store";\nexport function load(${params}) {\n  return ${call};\n}\n`;
const API = {
  "src/store.ts": "export function get(key) { return key; }\nexport function set(key, value) { return value; }\nexport default { get, set };\n",
  "src/other.ts": "export function get(key) { return key; }\n",
  "src/routes/seats.ts": seats("store.get(`seats:${tenantId}:${companyId}`)"),
  "src/auth/binding/bind.ts": "export function bind(claims) {\n  return claims.tid;\n}\n",
  "src/auth/session.ts": "export function who(claims) {\n  return claims.email;\n}\n",
};
const WEB = { "src/app.ts": 'export function save(dark) {\n  localStorage.setItem("theme", dark);\n}\n' };

/**
 * Repo "web" (tier spa) and repo "api" (tier api), shape spa-api. `api` and `web` replace files of
 * the defaults (a null value drops the file); `identity` and `profile` extend the profile.
 */
function ctxOf(t, { api = {}, web = {}, identity = {}, profile = {} } = {}) {
  const dir = tempDir("wr-s4-", t);
  const files = (base, extra) => Object.fromEntries(Object.entries({ ...base, ...extra }).filter(([, v]) => v !== null));
  initRepo(join(dir, "web"), files(WEB, web));
  initRepo(join(dir, "api"), files(API, api));
  const p = { schemaVersion: 1, shape: "spa-api",
    repos: [{ id: "web", path: ".", tiers: ["spa"] }, { id: "api", path: "../api", tiers: ["api"] }],
    identity: { ...IDENTITY, ...identity }, ...profile };
  const ws = openWorkspace(join(dir, "web", ".claude", "webrig.json"), p);
  return { ws, st: scanState(ws), paired: () => true };
}

/** A typescript package directory: from the repository root, or WEBRIG_TEST_TYPESCRIPT_DIR. */
function typescriptDir() {
  if (process.env.WEBRIG_TEST_TYPESCRIPT_DIR) return process.env.WEBRIG_TEST_TYPESCRIPT_DIR;
  try {
    return join(createRequire(join(process.cwd(), "package.json")).resolve("typescript/package.json"), "..");
  } catch {
    return null;
  }
}

const brief = (r) => [r.id, r.status, r.repo, r.file, r.line, r.reason];
const of = (results, id) => results.filter((r) => r.id === id);
const FIXED = "Cache key is a fixed string, so it is shared across tenant, company; build it from the isolation identifiers.";
const CANDIDATE_KEY = "UNVERIFIED (candidate): this cache key is not a string or template literal, so its isolation parts are not checked; build the key in a template literal from the isolation identifiers.";

test("S4 is registered with the check registry: isolation and binding read api, spa reads spa", () => {
  assert.ok(MODULES.includes(S4));
  assert.deepEqual(S4.CHECK, { id: "S4", parts: [
    { id: "S4.spa", tiers: ["spa"], diffOnly: false },
    { id: "S4.isolation", tiers: ["api"], diffOnly: false },
    { id: "S4.binding", tiers: ["api"], diffOnly: false },
  ] });
});

test("the defaults pass: one location-less PASS per part", (t) => {
  const results = run(ctxOf(t));
  assert.deepEqual(results.map((r) => [r.id, r.status, r.file, r.line]), [
    ["S4.spa", "PASS", null, null],
    ["S4.isolation", "PASS", null, null],
    ["S4.binding", "PASS", null, null],
  ]);
  for (const r of results) assert.ok(typeof r.match === "string" && r.match !== "");
});

test("a fixed-string cache key is a FAIL at its line, with the call as match", (t) => {
  const results = of(run(ctxOf(t, { api: { "src/routes/seats.ts": seats('store.get("seats")') } })), "S4.isolation");
  assert.deepEqual(results.map(brief), [["S4.isolation", "FAIL", "api", "src/routes/seats.ts", 3, FIXED]]);
  assert.equal(results[0].match, 'store.get("seats")');
  assert.equal(results[0].evidence, 'return store.get("seats");');
});

test("a template without substitutions is a fixed string too", (t) => {
  const results = of(run(ctxOf(t, { api: { "src/routes/seats.ts": seats("store.set(`seats`, 1)") } })), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.match, r.reason]), [["FAIL", "store.set(`seats`)", FIXED]]);
});

test("a template missing an isolation part is a FAIL naming the missing parts", (t) => {
  const one = of(run(ctxOf(t, { api: { "src/routes/seats.ts": seats("store.get(`seats:${tenantId}`)") } })), "S4.isolation");
  assert.deepEqual(one.map(brief), [["S4.isolation", "FAIL", "api", "src/routes/seats.ts", 3,
    "Cache key does not include company; build it from the isolation identifiers."]]);
  assert.equal(one[0].match, "store.get(`seats:${…}`)");
  const both = of(run(ctxOf(t, { api: { "src/routes/seats.ts": seats("store.get(`seats:${region}`)") } })), "S4.isolation");
  assert.deepEqual(both.map((r) => [r.status, r.reason]), [["FAIL", "Cache key does not include tenant, company; build it from the isolation identifiers."]]);
});

test("a template holding every isolation part gives no result line, and the part passes", (t) => {
  const results = of(run(ctxOf(t)), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.file]), [["PASS", null]]);
});

test("a variable key is UNVERIFIED (candidate); so is a call with no argument at keyArg", (t) => {
  const variable = of(run(ctxOf(t, { api: { "src/routes/seats.ts": seats("store.get(key)", "key") } })), "S4.isolation");
  assert.deepEqual(variable.map(brief), [["S4.isolation", "UNVERIFIED", "api", "src/routes/seats.ts", 3, CANDIDATE_KEY]]);
  assert.equal(variable[0].match, "store.get(key)");
  const none = of(run(ctxOf(t, { api: { "src/routes/seats.ts": seats("store.get()") } })), "S4.isolation");
  assert.deepEqual(none.map((r) => [r.status, r.line, r.match, r.reason]), [["UNVERIFIED", 3, "store.get()",
    "UNVERIFIED (candidate): this call has no argument at keyArg 0, so its cache key is not checked; check keyArg in identity.keyedCalls."]]);
});

const NO_KEYED_CALL = "UNVERIFIED (needs spec): no call to a method of an identity.keyedCalls module was found, so no cache key is checked for isolation; "
  + "check the module and methods in identity.keyedCalls.";

test("a get imported from another module, or a method not listed, is not a checked call: with no other call, no PASS", (t) => {
  const src = 'import { get } from "../other";\nimport * as store from "../store";\nexport const a = get("seats");\nexport const b = store.has("seats");\n';
  const results = of(run(ctxOf(t, { api: { "src/routes/seats.ts": src } })), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match, r.reason]), [["UNVERIFIED", null, null, "identity.keyedCalls", NO_KEYED_CALL]]);
});

test("keyedCalls whose module is never called give one location-less UNVERIFIED (needs spec) naming identity.keyedCalls, and no PASS", (t) => {
  const results = of(run(ctxOf(t, { identity: { keyedCalls: [{ module: "api:src/other.ts", methods: ["put"], keyArg: 0 }] } })), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match, r.reason]), [["UNVERIFIED", null, null, "identity.keyedCalls", NO_KEYED_CALL]]);
});

test("named, aliased, default and require bindings of the module are checked", (t) => {
  const src = [
    'import { get, set as put } from "../store";',
    'import store from "../store";',
    'const cjs = require("../store");',
    'export const a = get("a");',
    'export const b = put("b", 1);',
    'export const c = store.set("c", 1);',
    'export const d = cjs.get("d");',
    "",
  ].join("\n");
  const results = of(run(ctxOf(t, { api: { "src/routes/seats.ts": src } })), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [
    ["FAIL", 4, 'get("a")'],
    ["FAIL", 5, 'put("b")'],
    ["FAIL", 6, 'store.set("c")'],
    ["FAIL", 7, 'cjs.get("d")'],
  ]);
});

test("identity.keyedCalls null or empty gives one location-less UNVERIFIED naming it", (t) => {
  for (const keyedCalls of [null, []]) {
    const results = of(run(ctxOf(t, { identity: { keyedCalls } })), "S4.isolation");
    assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match, r.reason]), [["UNVERIFIED", null, null, "identity.keyedCalls",
      "UNVERIFIED (needs spec): identity.keyedCalls is not set, so no cache or shared-state key is checked for isolation; run scan or list the keyed calls in identity.keyedCalls."]], String(keyedCalls));
  }
});

test("identity.isolationIdentifiers not set: one UNVERIFIED naming it; templates are candidates, a fixed string still fails", (t) => {
  const src = 'import * as store from "../store";\nexport const a = (tenantId) => store.get(`a:${tenantId}`);\nexport const b = store.get("b");\n';
  const results = of(run(ctxOf(t, { identity: { isolationIdentifiers: null }, api: { "src/routes/seats.ts": src } })), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match, r.reason]), [
    ["UNVERIFIED", null, "identity.isolationIdentifiers",
      "UNVERIFIED (needs spec): identity.isolationIdentifiers has no identifiers for tenant, company, so template cache keys are not checked; run scan or list the identifiers of each isolation key part."],
    ["UNVERIFIED", 2, "store.get(`a:${…}`)",
      "UNVERIFIED (candidate): this cache key is a template, but identity.isolationIdentifiers is not complete, so its isolation parts are not checked; set identity.isolationIdentifiers."],
    ["FAIL", 3, 'store.get("b")', FIXED],
  ]);
});

test("identity.isolationKey not set: one UNVERIFIED naming it; every checked key is a candidate", (t) => {
  const src = 'import * as store from "../store";\nexport const a = (tenantId) => store.get(`a:${tenantId}`);\nexport const b = store.get("b");\n';
  const results = of(run(ctxOf(t, { identity: { isolationKey: [] }, api: { "src/routes/seats.ts": src } })), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [
    ["UNVERIFIED", null, "identity.isolationKey"],
    ["UNVERIFIED", 2, "store.get(`a:${…}`)"],
    ["UNVERIFIED", 3, 'store.get("b")'],
  ]);
  assert.equal(results[0].reason, "UNVERIFIED (needs spec): identity.isolationKey is not set, so cache keys are not checked for isolation; run scan or set identity.isolationKey to the parts that scope data.");
  assert.match(results[2].reason, /^UNVERIFIED \(candidate\): /);
});

test("a keyedCalls module that names no file is one UNVERIFIED (needs spec)", (t) => {
  const results = of(run(ctxOf(t, { identity: { keyedCalls: [{ module: "api:src/missing.ts", methods: ["get"], keyArg: 0 }] } })), "S4.isolation");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.match, r.reason]), [["UNVERIFIED", null, "identity.keyedCalls",
    "UNVERIFIED (needs spec): identity.keyedCalls module api:src/missing.ts names no JS or TS file, so its calls are not checked; correct the module."]]);
});

test("S4.spa: a token stored in localStorage is UNVERIFIED (candidate); a theme is not", (t) => {
  const src = [
    "export function save(idToken, jwt, v, dark) {",
    '  localStorage.setItem("x", idToken);',
    '  window.sessionStorage.setItem("k", jwt);',
    "  localStorage.token = v;",
    '  localStorage["refresh"] = v;',
    '  localStorage.setItem("theme", dark);',
    '  localStorage.setItem("accessToken", v);',
    "}",
    "",
  ].join("\n");
  const results = of(run(ctxOf(t, { web: { "src/app.ts": src } })), "S4.spa");
  const reason = "UNVERIFIED (candidate): this browser-storage write may hold a token, which belongs only in the MSAL cache; keep tokens out of localStorage and sessionStorage.";
  assert.deepEqual(results.map(brief), [
    ["S4.spa", "UNVERIFIED", "web", "src/app.ts", 2, reason],
    ["S4.spa", "UNVERIFIED", "web", "src/app.ts", 3, reason],
    ["S4.spa", "UNVERIFIED", "web", "src/app.ts", 4, reason],
  ]);
  assert.deepEqual(results.map((r) => r.match), ['localStorage.setItem("x", idToken)', 'window.sessionStorage.setItem("k", jwt)', "localStorage.token = v"]);
  assert.equal(results[0].evidence, 'localStorage.setItem("x", idToken);');
});

test("S4.spa: a token inside a stored object or call counts", (t) => {
  const src = 'export function save(accessToken) {\n  localStorage.setItem("auth", JSON.stringify({ accessToken }));\n}\n';
  const results = of(run(ctxOf(t, { web: { "src/app.ts": src } })), "S4.spa");
  assert.deepEqual(results.map((r) => [r.status, r.line]), [["UNVERIFIED", 2]]);
});

test("S4.binding: an editable claim read under bindingPath is a candidate; the same read elsewhere is not", (t) => {
  const bind = "export function bind(claims) {\n  const { upn, tid } = claims;\n  return claims.email ?? upn;\n}\n";
  const results = of(run(ctxOf(t, { api: { "src/auth/binding/bind.ts": bind } })), "S4.binding");
  const reason = (c) => `UNVERIFIED (candidate): tenant binding reads the ${c} claim, which the user can change; bind by the tenant id and the stored link instead.`;
  assert.deepEqual(results.map(brief), [
    ["S4.binding", "UNVERIFIED", "api", "src/auth/binding/bind.ts", 2, reason("upn")],
    ["S4.binding", "UNVERIFIED", "api", "src/auth/binding/bind.ts", 3, reason("email")],
  ]);
  assert.deepEqual(results.map((r) => r.match), ["upn: { upn, tid }", "email: claims.email"]);
  // src/auth/session.ts reads claims.email outside bindingPath: nothing.
  assert.deepEqual(of(run(ctxOf(t)), "S4.binding").map((r) => r.status), ["PASS"]);
});

test("S4.binding: a claim written, not read, is not a candidate", (t) => {
  const bind = "export function bind(user, tid) {\n  user.email = tid;\n}\n";
  assert.deepEqual(of(run(ctxOf(t, { api: { "src/auth/binding/bind.ts": bind } })), "S4.binding").map((r) => r.status), ["PASS"]);
});

test("identity.bindingPath null gives one location-less UNVERIFIED naming it; a string ref also works", (t) => {
  const results = of(run(ctxOf(t, { identity: { bindingPath: null } })), "S4.binding");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.match, r.reason]), [["UNVERIFIED", null, "identity.bindingPath",
    "UNVERIFIED (needs spec): identity.bindingPath is not set, so tenant binding is not checked for editable claims; run scan or set it to the tenant-binding code."]]);
  const single = of(run(ctxOf(t, { identity: { bindingPath: "api:src/auth/**" } })), "S4.binding");
  assert.deepEqual(single.map((r) => [r.status, r.file, r.match]), [["UNVERIFIED", "src/auth/session.ts", "email: claims.email"]]);
});

test("a partial file gives one UNVERIFIED (candidate) per part that reads it", (t) => {
  const deep = "f(".repeat(2e4) + ")".repeat(2e4) + "\n";
  const results = run(ctxOf(t, { web: { "src/app.ts": deep }, api: { "src/auth/binding/bind.ts": deep } }));
  assert.deepEqual(results.map((r) => [r.id, r.status, r.file, r.line, r.reason]), [
    ["S4.spa", "UNVERIFIED", "src/app.ts", null,
      "UNVERIFIED (candidate): reading this file stopped early, so token storage after that point may be missed; reduce the nesting depth of the file."],
    ["S4.isolation", "UNVERIFIED", "src/auth/binding/bind.ts", null,
      "UNVERIFIED (candidate): reading this file stopped early, so cache calls after that point may be missed; reduce the nesting depth of the file."],
    ["S4.binding", "UNVERIFIED", "src/auth/binding/bind.ts", null,
      "UNVERIFIED (candidate): reading this file stopped early, so claim reads after that point may be missed; reduce the nesting depth of the file."],
  ]);
});

test("registry: S4.spa is skipped on integration; isolation and binding are skipped on spa-direct", (t) => {
  const integration = runChecks(ctxOf(t, { profile: { shape: "integration" } }), { checks: ["S4"] });
  assert.deepEqual(integration.skipped.find((s) => s.id === "S4.spa"), { id: "S4.spa", reason: "S4.spa does not apply to the integration shape." });
  assert.deepEqual(integration.results.map((r) => [r.id, r.status]), [["S4.isolation", "PASS"], ["S4.binding", "PASS"]]);
  const direct = runChecks(ctxOf(t, { profile: { shape: "spa-direct" } }), { checks: ["S4"] });
  assert.deepEqual(direct.results.map((r) => [r.id, r.status]), [["S4.spa", "PASS"]]);
  assert.deepEqual(direct.skipped.map((s) => s.id), ["S4.api-token", "S4.outbound", "S4.isolation", "S4.binding"]);
});

test("with TypeScript the results are the same", { skip: typescriptDir() ? false : "typescript is not installed" }, (t) => {
  const gitignore = { ".gitignore": "node_modules/\n" };
  const files = {
    api: { ...gitignore,
      "src/routes/seats.ts": 'import * as store from "../store";\nexport const a = (tenantId: string) => store.get(`a:${tenantId}` as string);\nexport const b = (k: string) => store.set(k!, 1);\n',
      "src/auth/binding/bind.ts": "export function bind(claims: { email: string }) {\n  return (claims as any).email;\n}\n" },
    web: { ...gitignore, "src/app.tsx": 'export const A = (p: { idToken: string }) => { localStorage.setItem("t", p.idToken); return <p />; };\n' },
  };
  const plain = ctxOf(t, files);
  const typed = ctxOf(t, files);
  for (const repo of typed.ws.repos) {
    mkdirSync(join(repo.root, "node_modules"), { recursive: true });
    symlinkSync(typescriptDir(), join(repo.root, "node_modules", "typescript"), "junction");
  }
  const withTs = { ...typed, st: scanState(typed.ws) };
  for (const repo of withTs.st.repos) assert.ok(withTs.st.tsFor(repo), `typescript loads from repo ${repo.id}`);
  const a = run(plain);
  assert.deepEqual(run(withTs), a);
  assert.deepEqual(a.map((r) => [r.id, r.status, r.file, r.line, r.match]), [
    ["S4.spa", "UNVERIFIED", "src/app.tsx", 1, 'localStorage.setItem("t", p.idToken)'],
    ["S4.isolation", "FAIL", "src/routes/seats.ts", 2, "store.get(`a:${…}`)"],
    ["S4.isolation", "UNVERIFIED", "src/routes/seats.ts", 3, "store.set(k)"],
    ["S4.binding", "UNVERIFIED", "src/auth/binding/bind.ts", 2, "email: claims.email"],
  ]);
});
