import { test } from "node:test";
import assert from "node:assert/strict";
import { toJson, toSarif, exitCode } from "../../plugins/webrig/scripts/lib/output.mjs";

const r = (over) => ({
  id: "S4.isolation", status: "FAIL", reason: "Bad call.", repo: "api", file: "src/a.ts", line: 3,
  fingerprint: "f".repeat(32), evidence: "bad()", new: true, accepted: false, ...over,
});

test("toJson has exactly the documented keys, in order", () => {
  const out = JSON.parse(toJson({ mode: "diff", bases: { api: "abc" }, results: [r({})] }));
  assert.deepEqual(Object.keys(out), ["schemaVersion", "mode", "bases", "results", "skipped"]);
  assert.deepEqual(out.skipped, []);
  assert.equal(out.schemaVersion, 1);
  assert.deepEqual(Object.keys(out.results[0]),
    ["id", "status", "reason", "repo", "file", "line", "fingerprint", "evidence", "new", "accepted"]);
});

test("toSarif header and rules", () => {
  const s = JSON.parse(toSarif({ results: [r({}), r({ line: 4 }), r({ id: "S5.x" })], profileRel: ".claude/webrig.json" }));
  assert.equal(s.version, "2.1.0");
  assert.match(s.$schema, /sarif-schema-2\.1\.0/);
  assert.equal(s.runs.length, 1);
  assert.equal(s.runs[0].tool.driver.name, "webrig");
  assert.deepEqual(s.runs[0].tool.driver.rules, [{ id: "S4.isolation" }, { id: "S5.x" }]);
});

test("skipped follows results in JSON and is runs[0].properties.skipped in SARIF", () => {
  const skipped = [{ id: "S5.interface", reason: "S5 does not apply to the spa-api shape." }];
  const out = JSON.parse(toJson({ mode: "audit", bases: {}, results: [r({})], skipped }));
  assert.deepEqual(Object.keys(out), ["schemaVersion", "mode", "bases", "results", "skipped"]);
  assert.deepEqual(out.skipped, skipped);
  const s = JSON.parse(toSarif({ results: [r({})], profileRel: ".claude/webrig.json", skipped }));
  assert.deepEqual(s.runs[0].properties.skipped, skipped);
});

const run0 = (results, extra = {}) => JSON.parse(toSarif({ results, profileRel: ".claude/webrig.json", primaryRepo: "api", ...extra })).runs[0];
const one = (res, extra = {}) => run0([res], extra).results;

test("new FAIL is error / new", () => {
  const [x] = one(r({}));
  assert.equal(x.level, "error");
  assert.equal(x.baselineState, "new");
  assert.equal(x.ruleId, "S4.isolation");
  assert.equal(x.message.text, "Bad call.");
  assert.deepEqual(x.partialFingerprints, { "webrig/v1": "f".repeat(32) });
  assert.deepEqual(x.locations[0].physicalLocation,
    { artifactLocation: { uri: "src/a.ts" }, region: { startLine: 3 } });
});

test("a result in another repo carries its repo id as uriBaseId, described once in originalUriBaseIds", () => {
  const run = run0([r({ repo: "web", file: "src/app.ts" }), r({ repo: "web", file: "src/b.ts" }), r({})]);
  assert.deepEqual(run.results[0].locations[0].physicalLocation.artifactLocation, { uri: "src/app.ts", uriBaseId: "web" });
  assert.deepEqual(run.results[2].locations[0].physicalLocation.artifactLocation, { uri: "src/a.ts" });
  assert.deepEqual(run.originalUriBaseIds, { web: { description: { text: "Repository web" } } });
});

test("with no primary repo every located result carries its repo id", () => {
  const run = run0([r({})], { primaryRepo: null });
  assert.deepEqual(run.results[0].locations[0].physicalLocation.artifactLocation, { uri: "src/a.ts", uriBaseId: "api" });
  assert.equal("originalUriBaseIds" in run0([r({})]), false);
});

test("new UNVERIFIED is note / new", () => {
  const [x] = one(r({ status: "UNVERIFIED" }));
  assert.equal(x.level, "note");
  assert.equal(x.baselineState, "new");
});

test("existing FAIL is note / unchanged", () => {
  const [x] = one(r({ new: false }));
  assert.equal(x.level, "note");
  assert.equal(x.baselineState, "unchanged");
});

test("PASS is omitted", () => {
  assert.deepEqual(one(r({ status: "PASS" })), []);
});

test("accepted result carries an external suppression with the entry's reason", () => {
  const [x] = one(r({ accepted: true }), { accepted: [{ fingerprint: "f".repeat(32), check: "S4", reason: "Known", source: "x" }] });
  assert.deepEqual(x.suppressions, [{ kind: "external", justification: "Known" }]);
});

test("accepted result without a matching entry falls back to its own reason", () => {
  const [x] = one(r({ accepted: true }));
  assert.deepEqual(x.suppressions, [{ kind: "external", justification: "Bad call." }]);
});

test("non-accepted result has no suppressions", () => {
  assert.equal("suppressions" in one(r({}))[0], false);
});

test("location-less result points at the profile, line 1", () => {
  const [x] = one(r({ repo: null, file: null, line: null }));
  assert.deepEqual(x.locations[0].physicalLocation,
    { artifactLocation: { uri: ".claude/webrig.json" }, region: { startLine: 1 } });
});

test("backslashes in the location become forward slashes", () => {
  const [x] = one(r({ file: ["src", "a.ts"].join(String.fromCharCode(92)) }));
  assert.equal(x.locations[0].physicalLocation.artifactLocation.uri, "src/a.ts");
});

test("secret-shaped evidence is redacted in JSON and SARIF", () => {
  const secret = "-----BEGIN " + "PRIVATE KEY-----";
  const res = r({ evidence: `x ${secret} y` });
  const j = JSON.parse(toJson({ mode: "audit", bases: {}, results: [res] }));
  assert.ok(j.results[0].evidence.includes("[redacted]"));
  assert.ok(!j.results[0].evidence.includes(secret));
  const [x] = one(res);
  assert.ok(x.properties.evidence.includes("[redacted]"));
  assert.ok(!JSON.stringify(x).includes(secret));
});

const ci = (over) => ({ failOn: "new", failOnUnverified: false, ...over });

test("exitCode truth table", () => {
  assert.equal(exitCode([r({})], ci(), "diff"), 1);
  assert.equal(exitCode([r({ new: false })], ci(), "diff"), 0);
  assert.equal(exitCode([r({ new: false })], ci({ failOn: "any" }), "diff"), 1);
  assert.equal(exitCode([r({ accepted: true })], ci(), "diff"), 0);
  assert.equal(exitCode([r({ status: "UNVERIFIED" })], ci(), "diff"), 0);
  assert.equal(exitCode([r({ status: "UNVERIFIED" })], ci({ failOnUnverified: true }), "diff"), 1);
  assert.equal(exitCode([r({ status: "UNVERIFIED", new: false })], ci({ failOnUnverified: true }), "diff"), 0);
  assert.equal(exitCode([r({ new: false })], ci(), "audit"), 1);
  assert.equal(exitCode([r({ status: "PASS" })], ci(), "audit"), 0);
  assert.equal(exitCode([], ci(), "diff"), 0);
});
