import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createRequire } from "node:module";
import { mkdirSync, symlinkSync } from "node:fs";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { MODULES, runChecks } from "../../plugins/webrig/scripts/checks/index.mjs";
import * as S3 from "../../plugins/webrig/scripts/checks/s3-errors.mjs";
import * as common from "../../plugins/webrig/scripts/checks/common.mjs";

const { run } = S3;
const isTestFile = (rel) => common.isTestFile(rel);

const PATTERN = "^([A-Z0-9_]+): ";
const ERRORS = {
  mapPath: "api:src/pipeline/errors.ts",
  codesPath: "web:src/contract",
  codesExport: "ErrorCodes",
  renderPath: "web:src/ui/errors/**",
  alCodeSource: "odata-error.code",
  alCodePattern: PATTERN,
};
const MAP_OK = 'export function send(res, code, message, correlationId) {\n  res.status(500).json({ code, message, correlationId });\n}\n';
const API = { "src/routes/orders.ts": "export function load(order) {\n  return order.id;\n}\n", "src/pipeline/errors.ts": MAP_OK };
const WEB = {
  "src/contract/codes.ts": "export const ErrorCodes = {\n  NOT_FOUND: 404,\n  BLOCKED: 409,\n};\n",
  "src/ui/errors/ErrorText.tsx": 'export const text = { not: t("NOT_FOUND"), blocked: t("BLOCKED") };\n',
};

/**
 * Repo "api" (tier api) and repo "web" (tiers spa and contract), shape spa-api. `api` and `web`
 * replace files of the defaults (a null value drops the file); `errors` and `profile` extend the profile.
 */
function ctxOf(t, { api = {}, web = {}, errors = {}, profile = {}, apiRepo = {} } = {}) {
  const dir = tempDir("wr-s3-", t);
  const files = (base, extra) => Object.fromEntries(Object.entries({ ...base, ...extra }).filter(([, v]) => v !== null));
  initRepo(join(dir, "web"), files(WEB, web));
  initRepo(join(dir, "api"), files(API, api));
  const p = { schemaVersion: 1, shape: "spa-api",
    repos: [{ id: "web", path: ".", tiers: ["spa", "contract"] }, { id: "api", path: "../api", tiers: ["api"], ...apiRepo }],
    errors: { ...ERRORS, ...errors }, observability: { correlationHeader: "X-Correlation-Id" }, ...profile };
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
const MESSAGE_FAIL = "Error handling matches on translatable message text; match on the error code instead.";

test("S3 is registered with the check registry: S3.message-text reads api, S3.render reads spa and contract", () => {
  assert.ok(MODULES.includes(S3));
  assert.deepEqual(S3.CHECK, { id: "S3", parts: [
    { id: "S3.message-text", tiers: ["api"], diffOnly: false },
    { id: "S3.render", tiers: ["spa", "contract"], diffOnly: false },
  ] });
});

test("the defaults pass: one location-less PASS per part", (t) => {
  const results = run(ctxOf(t));
  assert.deepEqual(results.map((r) => [r.id, r.status, r.file, r.line]), [
    ["S3.message-text", "PASS", null, null],
    ["S3.render", "PASS", null, null],
  ]);
  for (const r of results) assert.ok(typeof r.match === "string" && r.match !== "");
});

test("comparing err.message with a string is a FAIL at its line, with the compared text as match", (t) => {
  const results = run(ctxOf(t, { api: { "src/routes/orders.ts": 'export function f(err) {\n  if (err.message === "Contoso customer blocked") return 1;\n}\n' } }));
  assert.deepEqual(of(results, "S3.message-text").map(brief), [
    ["S3.message-text", "FAIL", "api", "src/routes/orders.ts", 2, MESSAGE_FAIL],
  ]);
  const r = of(results, "S3.message-text")[0];
  assert.equal(r.match, 'err.message === "Contoso customer blocked"');
  assert.equal(r.evidence, 'if (err.message === "Contoso customer blocked") return 1;');
});

test("test files (.test., .spec., a __tests__ folder) are left out of S3.message-text; a file only named like one is not", (t) => {
  const src = 'export function f(err) {\n  if (err.message === "blocked") return 1;\n}\n';
  const results = run(ctxOf(t, { api: {
    "src/routes/orders.test.ts": src, "src/routes/orders.spec.js": src, "src/__tests__/orders.ts": src, "test/orders.test.mjs": src,
    "src/routes/contest.ts": src,
  } }));
  assert.deepEqual(of(results, "S3.message-text").map(brief), [
    ["S3.message-text", "FAIL", "api", "src/routes/contest.ts", 2, MESSAGE_FAIL],
  ]);
});

test("isTestFile: .test. or .spec. before a JS or TS extension, or a __tests__ segment", () => {
  for (const rel of ["a.test.ts", "src/a.spec.tsx", "src/a.test.mjs", "src/A.Test.JS", "src/__tests__/a.ts", "__tests__/a.js"]) assert.ok(isTestFile(rel), rel);
  for (const rel of ["src/contest.ts", "src/a.test.json", "src/test/a.ts", "src/a.testing.ts", "src/x__tests__/a.ts"]) assert.ok(!isTestFile(rel), rel);
});

test("err.message.includes(…), a string on the left and err['message'] are each a FAIL", (t) => {
  const src = [
    "export function f(err) {",
    '  if (err.message.includes("blocked")) return 1;',
    '  if ("Fabrikam" != err["message"]) return 2;',
    '  if (err.message.startsWith(`Contoso`)) return 3;',
    "}",
    "",
  ].join("\n");
  const results = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src } })), "S3.message-text");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [
    ["FAIL", 2, 'err.message.includes("blocked")'],
    ["FAIL", 3, '"Fabrikam" != err.message'],
    ["FAIL", 4, "err.message.startsWith(`…`)"],
  ]);
});

test("err.message passed to includes, match or a regex test is a FAIL", (t) => {
  const src = [
    "export function f(err, KNOWN) {",
    "  if (KNOWN.includes(err.message)) return 1;",
    "  if (/blocked/.test(err.message)) return 2;",
    "  if (err.message.match(/blocked/)) return 3;",
    "}",
    "",
  ].join("\n");
  const results = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src } })), "S3.message-text");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [
    ["FAIL", 2, "KNOWN.includes(err.message)"],
    ["FAIL", 3, "/blocked/.test(err.message)"],
    ["FAIL", 4, "err.message.match(/blocked/)"],
  ]);
});

test("a message-prefix regex equal to errors.alCodePattern is allowed only when alCodeSource is message-prefix", (t) => {
  const src = 'export function f(err) {\n  return /^([A-Z0-9_]+): /.test(err.message);\n}\n';
  const prefixed = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src }, errors: { alCodeSource: "message-prefix" } })), "S3.message-text");
  assert.deepEqual(prefixed.map((r) => r.status), ["PASS"]);
  const odata = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src } })), "S3.message-text");
  assert.deepEqual(odata.map((r) => [r.status, r.line, r.match]), [["FAIL", 2, `/${PATTERN}/.test(err.message)`]]);
});

test("message-prefix: a binding to the pattern literal or to new RegExp(pattern) is allowed; another pattern or flags-only match is not", (t) => {
  const src = [
    "const CODE = /^([A-Z0-9_]+): /g;",
    'const BUILT = new RegExp("^([A-Z0-9_]+): ");',
    "const OTHER = /^blocked/;",
    "export function f(err) {",
    "  CODE.test(err.message);",
    "  err.message.match(BUILT);",
    "  OTHER.test(err.message);",
    "  /^([A-Z0-9_]+):/.test(err.message);",
    "}",
    "",
  ].join("\n");
  const results = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src }, errors: { alCodeSource: "message-prefix" } })), "S3.message-text");
  assert.deepEqual(results.map((r) => [r.status, r.line]), [["FAIL", 7], ["FAIL", 8]]);
});

test("message-prefix with errors.alCodePattern unset names the key; match/test are UNVERIFIED (candidate), includes and compares stay FAIL", (t) => {
  const src = [
    "export function f(err) {",
    "  /^([A-Z0-9_]+): /.test(err.message);",
    "  err.message.match(/^X/);",
    '  err.message.includes("BLOCKED: ");',
    '  if (err.message === "Contoso") return 1;',
    "}",
    "",
  ].join("\n");
  for (const alCodePattern of [null, undefined]) {
    const results = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src }, errors: { alCodeSource: "message-prefix", alCodePattern } })), "S3.message-text");
    assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [
      ["UNVERIFIED", null, "errors.alCodePattern"],
      ["UNVERIFIED", 2, "/^([A-Z0-9_]+): /.test(err.message)"],
      ["UNVERIFIED", 3, "err.message.match(/^X/)"],
      ["FAIL", 4, 'err.message.includes("BLOCKED: ")'],
      ["FAIL", 5, 'err.message === "Contoso"'],
    ], String(alCodePattern));
    assert.equal(results[0].reason, "UNVERIFIED (needs spec): errors.alCodePattern is not set while errors.alCodeSource is message-prefix, "
      + "so a parse of the code prefix cannot be told from message-text matching; set it to the pattern that reads the code prefix.");
    assert.equal(results[1].reason, "UNVERIFIED (candidate): this match or test on the error message may parse the code prefix, "
      + "but errors.alCodePattern is not set, so it is not checked; set errors.alCodePattern.");
  }
});

test("message-prefix with errors.alCodePattern unset and no message use gives only the key UNVERIFIED, no PASS", (t) => {
  const results = of(run(ctxOf(t, { errors: { alCodeSource: "message-prefix", alCodePattern: null } })), "S3.message-text");
  assert.deepEqual(results.map((r) => [r.status, r.match]), [["UNVERIFIED", "errors.alCodePattern"]]);
});

test("message-prefix does not allow includes or a comparison", (t) => {
  const src = 'export function f(err) {\n  return err.message.includes("BLOCKED: ");\n}\n';
  const results = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src }, errors: { alCodeSource: "message-prefix" } })), "S3.message-text");
  assert.deepEqual(results.map((r) => [r.status, r.line]), [["FAIL", 2]]);
});

test("a bare message variable and a message property compared with a variable are not message-text matches", (t) => {
  const src = 'export function f({ message }, err, expected) {\n  if (message === "x") return 1;\n  if (err.message === expected) return 2;\n}\n';
  const results = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src } })), "S3.message-text");
  assert.deepEqual(results.map((r) => r.status), ["PASS"]);
});

test("errors.mapPath is scanned even when it lies outside the api tier", (t) => {
  const map = 'export function map(err, res) {\n  if (err.message === "Fabrikam") res.status(400).json({ code: "X", correlationId: 1 });\n}\n';
  const results = of(run(ctxOf(t, { api: { "src/pipeline/errors.ts": map }, apiRepo: { tierPaths: { api: "src/routes/**" } } })), "S3.message-text");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line]), [["FAIL", "src/pipeline/errors.ts", 2]]);
});

test("with errors.mapPath null, S3.message-text still runs over the api tier", (t) => {
  const results = run(ctxOf(t, { api: { "src/routes/orders.ts": 'export const f = (e) => e.message == "x";\n' }, errors: { mapPath: null } }));
  assert.deepEqual(of(results, "S3.message-text").map((r) => [r.status, r.line]), [["FAIL", 1]]);
});

test("a code not rendered by the SPA is a FAIL at its definition", (t) => {
  const results = run(ctxOf(t, { web: { "src/ui/errors/ErrorText.tsx": 'export const text = { not: t("NOT_FOUND") };\n' } }));
  assert.deepEqual(of(results, "S3.render").map(brief), [
    ["S3.render", "FAIL", "web", "src/contract/codes.ts", 3,
      "Error code BLOCKED is not rendered by the SPA; add it to web:src/ui/errors/** or map it to a rendered code."],
  ]);
  const r = of(results, "S3.render")[0];
  assert.equal(r.match, "BLOCKED");
  assert.equal(r.evidence, "BLOCKED: 409,");
});

test("render literals count from object keys and values, compares, arrays and templates under renderPath only", (t) => {
  const codes = 'export const ErrorCodes = { A: 1, B: 2, C: 3, D: 4, E: 5 };\n';
  const render = [
    'export const text = { A: "Not found" };',
    'export const blocked = (c) => c === "B";',
    'export const list = ["C"];',
    "export const t2 = f(`D`);",
    "",
  ].join("\n");
  const results = run(ctxOf(t, { web: { "src/contract/codes.ts": codes, "src/ui/errors/ErrorText.tsx": render, "src/other.ts": 'export const e = "E";\n' } }));
  assert.deepEqual(of(results, "S3.render").map((r) => [r.status, r.match]), [["FAIL", "E"]]);
});

test("a code rendered only through a switch case label is rendered", (t) => {
  const render = 'export function text(code) {\n  switch (code) {\n    case "NOT_FOUND": return "Not found";\n    case "BLOCKED": return "Blocked";\n    default: return "";\n  }\n}\n';
  const results = of(run(ctxOf(t, { web: { "src/ui/errors/ErrorText.tsx": render } })), "S3.render");
  assert.deepEqual(results.map((r) => r.status), ["PASS"]);
});

test("switch (err.message) with a string case is a FAIL at the case", (t) => {
  const src = 'export function f(err) {\n  switch (err.message) {\n    case "Contoso customer blocked": return 1;\n  }\n}\n';
  const results = of(run(ctxOf(t, { api: { "src/routes/orders.ts": src } })), "S3.message-text");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [["FAIL", 3, 'err.message === "Contoso customer blocked"']]);
});

test("a string enum gives its member values; a member without a string value gives its name", (t) => {
  const codes = 'export enum ErrorCodes {\n  NotFound = "NOT_FOUND",\n  Blocked = "BLOCKED",\n  Gone,\n}\n';
  const render = 'export const text = { not: t("NOT_FOUND"), blocked: t("Blocked") };\n';
  const results = run(ctxOf(t, { web: { "src/contract/codes.ts": codes, "src/ui/errors/ErrorText.tsx": render } }));
  assert.deepEqual(of(results, "S3.render").map((r) => [r.status, r.line, r.match]), [["FAIL", 3, "BLOCKED"], ["FAIL", 4, "Gone"]]);
});

test("an array export gives its strings; any other item is an individual UNVERIFIED (candidate)", (t) => {
  const codes = 'export const ErrorCodes = [\n  "NOT_FOUND",\n  OTHER,\n  "BLOCKED",\n];\n';
  const results = of(run(ctxOf(t, { web: { "src/contract/codes.ts": codes } })), "S3.render");
  assert.deepEqual(results.map(brief), [
    ["S3.render", "UNVERIFIED", "web", "src/contract/codes.ts", 3,
      "UNVERIFIED (candidate): this ErrorCodes entry is not a string literal, so its code is not checked; write the code as a string literal."],
  ]);
  assert.equal(results[0].match, "ErrorCodes OTHER");
});

test("an export that is not an object, enum or array is one UNVERIFIED (candidate) at the export", (t) => {
  const codes = "export const ErrorCodes = Object.freeze(base);\n";
  const results = of(run(ctxOf(t, { web: { "src/contract/codes.ts": codes } })), "S3.render");
  assert.deepEqual(results.map(brief), [
    ["S3.render", "UNVERIFIED", "web", "src/contract/codes.ts", 1,
      "UNVERIFIED (candidate): ErrorCodes is not an object literal, a string enum or an array of strings, so its codes are not checked; export the codes as one of those."],
  ]);
});

test("errors.renderPath, errors.codesExport or errors.codesPath null gives one location-less UNVERIFIED naming the key", (t) => {
  for (const key of ["renderPath", "codesExport", "codesPath"]) {
    const results = of(run(ctxOf(t, { errors: { [key]: null } })), "S3.render");
    assert.equal(results.length, 1, key);
    const [r] = results;
    assert.deepEqual([r.status, r.file, r.line, r.match], ["UNVERIFIED", null, null, `errors.${key}`], key);
    assert.match(r.reason, new RegExp(`^UNVERIFIED \\(needs spec\\): errors\\.${key} is not set`), key);
  }
});

test("errors.renderPath naming no JS or TS file is one UNVERIFIED (needs spec), not a FAIL per code", (t) => {
  const results = of(run(ctxOf(t, { errors: { renderPath: "web:docs/**" } })), "S3.render");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.match, r.reason]), [
    ["UNVERIFIED", null, "errors.renderPath",
      "UNVERIFIED (needs spec): errors.renderPath web:docs/** names no JS or TS file, so the rendering of error codes is not checked; correct errors.renderPath."],
  ]);
});

test("no file under errors.codesPath exporting codesExport is one UNVERIFIED (needs spec)", (t) => {
  const results = of(run(ctxOf(t, { errors: { codesExport: "Codes" } })), "S3.render");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.reason]), [
    ["UNVERIFIED", null, "UNVERIFIED (needs spec): no file under errors.codesPath exports Codes, so no error code is checked; check errors.codesExport and errors.codesPath."],
  ]);
});

test("an error body with a code and no correlation id is UNVERIFIED (candidate); correlationId clears it", (t) => {
  const bad = 'export function send(res, code, message) {\n  res.status(500).json({ code, message });\n}\n';
  const results = of(run(ctxOf(t, { api: { "src/pipeline/errors.ts": bad } })), "S3.render");
  assert.deepEqual(results.map(brief), [
    ["S3.render", "UNVERIFIED", "api", "src/pipeline/errors.ts", 2,
      "UNVERIFIED (candidate): this error body has a code but no correlation id, so the failure cannot be traced; add correlationId or xCorrelationId to the body."],
  ]);
  assert.equal(results[0].match, "json({ code, message })");
  assert.deepEqual(of(run(ctxOf(t)), "S3.render").map((r) => r.status), ["PASS"]);
});

test("correlation_id, a camelCase correlationHeader and res.send also count; a body without code is not a candidate", (t) => {
  const map = [
    "export function a(res, code) { res.json({ code, correlation_id: 1 }); }",
    "export function b(res, code) { res.send({ code, xCorrelationId: 1 }); }",
    "export function c(res) { res.json({ ok: true }); }",
    "export function d(res, code) { res.send({ code }); }",
    "",
  ].join("\n");
  const results = of(run(ctxOf(t, { api: { "src/pipeline/errors.ts": map } })), "S3.render");
  assert.deepEqual(results.map((r) => [r.status, r.line, r.match]), [["UNVERIFIED", 4, "send({ code })"]]);
});

test("errors.mapPath null gives one UNVERIFIED naming the key for the correlation candidate; the codes are still checked", (t) => {
  const results = of(run(ctxOf(t, { errors: { mapPath: null }, web: { "src/ui/errors/ErrorText.tsx": 'export const x = "NOT_FOUND";\n' } })), "S3.render");
  assert.deepEqual(results.map((r) => [r.status, r.file, r.match]), [
    ["UNVERIFIED", null, "errors.mapPath"],
    ["FAIL", "src/contract/codes.ts", "BLOCKED"],
  ]);
  assert.match(results[0].reason, /^UNVERIFIED \(needs spec\): errors\.mapPath is not set/);
});

test("a partial file gives one UNVERIFIED (candidate); a code missing while a render file is partial is UNVERIFIED, not FAIL", (t) => {
  const deep = "f(".repeat(2e4) + ")".repeat(2e4) + "\n";
  const results = run(ctxOf(t, {
    api: { "src/routes/orders.ts": deep },
    web: { "src/ui/errors/ErrorText.tsx": 'export const x = "NOT_FOUND";\n' + deep },
  }));
  assert.deepEqual(results.map((r) => [r.id, r.status, r.file, r.line, r.reason]), [
    ["S3.message-text", "UNVERIFIED", "src/routes/orders.ts", null,
      "UNVERIFIED (candidate): reading this file stopped early, so message-text matches after that point may be missed; reduce the nesting depth of the file."],
    ["S3.render", "UNVERIFIED", "src/ui/errors/ErrorText.tsx", null,
      "UNVERIFIED (candidate): reading this file stopped early, so rendered codes after that point may be missed; reduce the nesting depth of the file."],
    ["S3.render", "UNVERIFIED", "src/contract/codes.ts", 3,
      "UNVERIFIED (candidate): error code BLOCKED was not found under web:src/ui/errors/**, but a file there could not be read in full, so it may be rendered; make that file readable, or add the code."],
  ]);
});

test("registry: S3.render is skipped on the integration shape; a missing spa tier is UNVERIFIED (tier missing)", (t) => {
  const integration = ctxOf(t, { profile: { shape: "integration" } });
  const out = runChecks(integration, { checks: ["S3"] });
  assert.deepEqual(out.skipped.find((s) => s.id === "S3.render"), { id: "S3.render", reason: "S3.render does not apply to the integration shape." });
  assert.ok(out.results.some((r) => r.id === "S3.message-text"));
  assert.ok(!out.results.some((r) => r.id === "S3.render"));

  const noSpa = ctxOf(t, { profile: { repos: [{ id: "web", path: ".", tiers: ["contract"] }, { id: "api", path: "../api", tiers: ["api"] }] } });
  const r = runChecks(noSpa, { checks: ["S3"] }).results.filter((x) => x.id === "S3.render");
  assert.deepEqual(r.map((x) => [x.status, x.reason]), [
    ["UNVERIFIED", "UNVERIFIED (tier missing): S3.render needs the spa tier, which no profiled repo holds; add it to a repo's tiers or tierPaths."],
  ]);
});

test("with TypeScript the results are the same", { skip: typescriptDir() ? false : "typescript is not installed" }, (t) => {
  const gitignore = { ".gitignore": "node_modules/\n" };
  const files = {
    api: { ...gitignore,
      "src/routes/orders.ts": 'export function f(err: Error) {\n  if ((err as Error).message === "Contoso") return 1;\n  return /^([A-Z0-9_]+): /.test(err.message!);\n}\n',
      "src/pipeline/errors.ts": "export const send = (res: any, code: string) => res.status(500).json({ code });\n" },
    web: { ...gitignore,
      "src/contract/codes.ts": 'export enum ErrorCodes {\n  NotFound = "NOT_FOUND",\n  Gone,\n}\n',
      "src/ui/errors/ErrorText.tsx": 'export const E = () => <p>{t("NOT_FOUND")}</p>;\n' },
    errors: { alCodeSource: "message-prefix" },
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
    ["S3.message-text", "FAIL", "src/routes/orders.ts", 2, 'err.message === "Contoso"'],
    ["S3.render", "FAIL", "src/contract/codes.ts", 3, "Gone"],
    ["S3.render", "UNVERIFIED", "src/pipeline/errors.ts", 1, "json({ code })"],
  ]);
});
