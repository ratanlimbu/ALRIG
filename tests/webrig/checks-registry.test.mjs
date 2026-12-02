import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { PART_IDS } from "../../plugins/webrig/scripts/lib/part-ids.mjs";
import { APPLIES, SHAPE_TIERS, PLACEHOLDER, runChecks, runDiffChecks } from "../../plugins/webrig/scripts/checks/index.mjs";

const finding = (id) => ({ id, status: "FAIL", reason: `${id} found.`, repo: "api", file: "src/a.ts", line: 1, evidence: "x", match: "x" });

/** Stub check modules (default S1 and S5, or [[checkId, parts]]): each returns one FAIL per part it runs and records the call. */
function stubs(spec = null) {
  const calls = [];
  const mod = (id, parts) => ({
    CHECK: { id, parts },
    run: () => { calls.push(`${id}.run`); return parts.filter((p) => !p.diffOnly).map((p) => finding(p.id)); },
    runDiff: () => { calls.push(`${id}.runDiff`); return parts.filter((p) => p.diffOnly).map((p) => finding(p.id)); },
  });
  if (spec) return { calls, modules: spec.map(([id, parts]) => mod(id, parts.map((p) => ({ diffOnly: false, ...p })))) };
  return {
    calls,
    modules: [
      mod("S1", [
        { id: "S1.handlers", tiers: ["contract", "api"], diffOnly: false },
        { id: "S1.legacy", tiers: ["contract", "api"], diffOnly: true },
      ]),
      mod("S5", [{ id: "S5.interface", tiers: ["api|worker"], diffOnly: false }]),
    ],
  };
}

/** A context over one api repo holding `tiers`, with the profile keys in `extra`. */
function ctxOf(t, tiers, extra = {}) {
  const ws = tempDir("wr-reg-", t);
  const api = join(ws, "api");
  initRepo(api, { "src/a.ts": "export const a = 1;\n" });
  const profile = { schemaVersion: 1, repos: [{ id: "api", path: ".", tiers }], ...extra };
  const w = openWorkspace(join(api, ".claude", "webrig.json"), profile);
  return { ws: w, st: scanState(w), paired: () => true };
}

const ids = (list) => list.map((x) => x.id);

test("APPLIES and SHAPE_TIERS hold the shape table of section 5.2", () => {
  assert.deepEqual(SHAPE_TIERS.integration, ["worker", "api", "partner-api", "data-plane", "bc-standard", "identity"]);
  assert.equal(SHAPE_TIERS.platform.length, 11);
  assert.equal(Object.hasOwn(SHAPE_TIERS, "custom"), false);
  assert.deepEqual(APPLIES["spa-direct"], ["S1", "S2", "S3", "S4", "S9"]);
  assert.deepEqual(APPLIES["spa-api"], ["S1", "S2", "S3", "S4", "S7", "S8", "S9"]);
  assert.deepEqual(APPLIES.integration, ["S2", "S3", "S4", "S5", "S7", "S8", "S9"]);
  assert.deepEqual(APPLIES["multi-tenant"], ["S1", "S2", "S3", "S4", "S5", "S7", "S8", "S9"]);
  assert.deepEqual(APPLIES.platform, ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9"]);
});

test("spa-api skips S5 and says so, and runs S1", (t) => {
  const s = stubs();
  const out = runChecks(ctxOf(t, ["contract", "api"], { shape: "spa-api" }), { checks: null, modules: s.modules });
  assert.deepEqual(out.skipped, [{ id: "S5.interface", reason: "S5 does not apply to the spa-api shape." }]);
  assert.deepEqual(ids(out.results), ["S1.handlers"]);
  assert.deepEqual(s.calls, ["S1.run"]);
});

test("spa-direct without contract.path skips S1 as a whole check", (t) => {
  const s = stubs();
  const without = runChecks(ctxOf(t, ["spa", "contract", "api"], { shape: "spa-direct", contract: { path: null } }),
    { checks: null, modules: s.modules });
  assert.deepEqual(without.skipped.filter((x) => x.id.startsWith("S1.")), [
    { id: "S1.handlers", reason: "S1 does not apply to the spa-direct shape without contract.path; set contract.path to run it." },
    { id: "S1.legacy", reason: "S1 does not apply to the spa-direct shape without contract.path; set contract.path to run it." },
  ]);
  assert.deepEqual(ids(without.results), []);
});

test("spa-direct with contract.path lists the contract tier, but not api", (t) => {
  const s = stubs([["S1", [{ id: "S1.handlers", tiers: ["contract", "spa"] }, { id: "S1.breaking", tiers: ["contract", "api"] }]]]);
  const out = runChecks(ctxOf(t, ["spa", "contract", "api"], { shape: "spa-direct", contract: { path: "api:src" } }),
    { checks: null, modules: s.modules });
  assert.deepEqual(ids(out.results), ["S1.handlers"]);
  assert.deepEqual(out.skipped, [{ id: "S1.breaking", reason: "S1.breaking does not apply to the spa-direct shape." }]);
});

test("on integration a part reading spa is skipped, and one reading the optional api tier is not", (t) => {
  const s = stubs([["S4", [{ id: "S4.spa", tiers: ["spa"] }, { id: "S4.isolation", tiers: ["api"] }]]]);
  const held = runChecks(ctxOf(t, ["spa", "api", "worker"], { shape: "integration" }), { checks: null, modules: s.modules });
  assert.deepEqual(held.skipped, [{ id: "S4.spa", reason: "S4.spa does not apply to the integration shape." }]);
  assert.deepEqual(ids(held.results), ["S4.isolation"]);
  const unheld = runChecks(ctxOf(t, ["worker"], { shape: "integration" }), { checks: null, modules: s.modules });
  assert.deepEqual(unheld.skipped.map((x) => x.id), ["S4.spa"]);
  assert.deepEqual(unheld.results.map((x) => [x.id, x.status, x.reason]), [["S4.isolation", "UNVERIFIED",
    "UNVERIFIED (tier missing): S4.isolation needs the api tier, which no profiled repo holds; add it to a repo's tiers or tierPaths."]]);
});

test("an either-or entry is listed when one of its tiers is listed for the shape", (t) => {
  const s = stubs([["S4", [{ id: "S4.spa", tiers: ["spa|api"] }, { id: "S4.isolation", tiers: ["api|worker"] }]]]);
  const out = runChecks(ctxOf(t, ["spa", "api", "worker"], { shape: "spa-direct" }), { checks: null, modules: s.modules });
  assert.deepEqual(ids(out.results), ["S4.spa"]);
  assert.deepEqual(out.skipped, [{ id: "S4.isolation", reason: "S4.isolation does not apply to the spa-direct shape." }]);
});

test("a listed tier that no repo holds is UNVERIFIED (tier missing), not a skip, and the part does not run", (t) => {
  const s = stubs();
  const out = runChecks(ctxOf(t, ["api"], { shape: "spa-api" }), { checks: ["S1"], modules: s.modules });
  const handlers = out.results.filter((x) => x.id === "S1.handlers");
  assert.equal(handlers.length, 1);
  assert.deepEqual(
    { status: handlers[0].status, reason: handlers[0].reason, repo: handlers[0].repo, file: handlers[0].file, line: handlers[0].line },
    { status: "UNVERIFIED",
      reason: "UNVERIFIED (tier missing): S1.handlers needs the contract tier, which no profiled repo holds; add it to a repo's tiers or tierPaths.",
      repo: null, file: null, line: null });
  assert.equal(out.skipped.some((x) => x.id === "S1.handlers"), false);
  assert.deepEqual(s.calls, []);
});

test("an either-or tier is held when one of its tiers is held", (t) => {
  const s = stubs();
  const out = runChecks(ctxOf(t, ["worker"], { shape: "integration" }), { checks: ["S5"], modules: s.modules });
  assert.deepEqual(out.results.map((x) => [x.id, x.status]), [["S5.interface", "FAIL"]]);
});

test("the custom shape lists the profiled tiers only, names the first unlisted tier, and a null shape behaves the same", (t) => {
  for (const shape of ["custom", null]) {
    const s = stubs([["S4", [
      { id: "S4.spa", tiers: ["api", "spa", "worker"] },
      { id: "S4.binding", tiers: ["spa|worker"] },
      { id: "S4.isolation", tiers: ["api", "contract"] },
    ]]]);
    const out = runChecks(ctxOf(t, ["api", "contract"], { shape }), { checks: null, modules: s.modules });
    assert.deepEqual(out.skipped, [
      { id: "S4.spa", reason: "S4.spa does not apply because no repo profiles the spa tier." },
      { id: "S4.binding", reason: "S4.binding does not apply because no repo profiles the spa or worker tier." },
    ], String(shape));
    assert.deepEqual(ids(out.results), ["S4.isolation"], String(shape));
  }
});

test("checks [S2] gives one v0.3 placeholder per S2 part and no S1 results", (t) => {
  const s = stubs();
  const out = runChecks(ctxOf(t, ["contract", "api"], { shape: "platform" }), { checks: ["S2"], modules: s.modules });
  const s2 = PART_IDS.filter((id) => id.startsWith("S2."));
  assert.equal(s2.length, 10);
  assert.deepEqual(out.skipped, s2.map((id) => ({ id, reason: "S2 arrives in WEBRIG v0.3." })));
  assert.deepEqual(out.results, []);
  assert.deepEqual(s.calls, []);
});

test("checks named add placeholders for unbuilt parts; the default run adds none", (t) => {
  const s = stubs();
  const named = runChecks(ctxOf(t, ["contract", "api"], { shape: "platform" }), { checks: ["S1"], modules: s.modules });
  assert.deepEqual(ids(named.results), ["S1.handlers"]);
  assert.deepEqual(named.skipped, [
    { id: "S1.schemas", reason: "S1.schemas is judged and arrives with review in WEBRIG v0.2." },
    { id: "S1.breaking", reason: "S1.breaking arrives in WEBRIG v0.2." },
    { id: "S1.expand-contract", reason: "S1.expand-contract arrives in WEBRIG v0.2." },
  ]);
  const plain = runChecks(ctxOf(t, ["contract", "api"], { shape: "platform" }), { checks: null, modules: s.modules });
  assert.deepEqual(plain.skipped, []);
});

test("PLACEHOLDER names the version each unbuilt part arrives in", () => {
  assert.equal(PLACEHOLDER("S2.drift"), "S2 arrives in WEBRIG v0.3.");
  assert.equal(PLACEHOLDER("S3.code-drift"), "S3.code-drift arrives in WEBRIG v0.3.");
  assert.equal(PLACEHOLDER("S6.token"), "S6 arrives in WEBRIG v0.4.");
  assert.equal(PLACEHOLDER("S9.retention"), "S9 arrives in WEBRIG v0.4.");
  for (const id of ["S1.schemas", "S3.refusals", "S4.api-token", "S4.outbound", "S5.atomic", "S5.revocation"]) {
    assert.equal(PLACEHOLDER(id), `${id} is judged and arrives with review in WEBRIG v0.2.`);
  }
});

test("diff-only parts run only through runDiffChecks", (t) => {
  const s = stubs();
  const ctx = ctxOf(t, ["contract", "api"], { shape: "platform" });
  assert.deepEqual(ids(runChecks(ctx, { checks: null, modules: s.modules }).results), ["S1.handlers", "S5.interface"]);
  const diff = runDiffChecks(ctx, ctx, { changed: new Map(), renames: new Map() }, { checks: null, modules: s.modules });
  assert.deepEqual(ids(diff.results), ["S1.legacy"]);
  assert.deepEqual(s.calls, ["S1.run", "S5.run", "S1.runDiff"]);
});

test("a check module that throws gives one UNVERIFIED per runnable part with the redacted error; other checks continue", (t) => {
  const s = stubs();
  const secret = "Account" + "Key=" + "abcdefghijkl" + "mnopqrstuvwx1234";
  const thrower = (kind) => ({ ...s.modules[0], [kind]: () => { throw new Error(`unexpected value ${secret}\nat line 2`); } });
  const ctx = ctxOf(t, ["contract", "api"], { shape: "platform" });
  const out = runChecks(ctx, { checks: null, modules: [thrower("run"), s.modules[1]] });
  assert.deepEqual(out.results.map((r) => [r.id, r.status, r.repo, r.file, r.line, r.match]), [
    ["S1.handlers", "UNVERIFIED", null, null, null, "S1 stopped with an error"],
    ["S5.interface", "FAIL", "api", "src/a.ts", 1, "x"],
  ]);
  assert.equal(out.results[0].reason, "UNVERIFIED (candidate): check S1 stopped with an error (unexpected value [redacted]), so its parts are not checked; "
    + "report this error to the WEBRIG maintainers.");
  const diff = runDiffChecks(ctx, ctx, { changed: new Map(), renames: new Map() }, { checks: null, modules: [thrower("runDiff"), s.modules[1]] });
  assert.deepEqual(diff.results.map((r) => [r.id, r.status, r.match]), [["S1.legacy", "UNVERIFIED", "S1 stopped with an error"]]);
  assert.ok(!JSON.stringify([out, diff]).includes(secret));
});

test("diff-only parts emit nothing in audit, not even tier missing; S1.handlers still reports the missing tier", (t) => {
  const out = runChecks(ctxOf(t, ["api"], { shape: "spa-api" }), { checks: null, audit: true });
  const s1 = out.results.filter((x) => x.id.startsWith("S1."));
  assert.deepEqual(s1.map((x) => [x.id, x.status]), [["S1.handlers", "UNVERIFIED"]]);
  assert.match(s1[0].reason, /^UNVERIFIED \(tier missing\): S1\.handlers needs the contract tier/);
  assert.equal(out.skipped.some((x) => x.id.startsWith("S1.")), false);
});

test("outside audit (each tree of a diff), diff-only parts with a missing tier are UNVERIFIED (tier missing), never a skip", (t) => {
  const out = runChecks(ctxOf(t, ["api"], { shape: "spa-api" }), { checks: null });
  const s1 = out.results.filter((x) => x.id.startsWith("S1."));
  assert.deepEqual(s1.map((x) => [x.id, x.status]),
    ["S1.handlers", "S1.legacy", "S1.breaking", "S1.expand-contract"].map((id) => [id, "UNVERIFIED"]));
  for (const r of s1) assert.match(r.reason, new RegExp(`^UNVERIFIED \\(tier missing\\): ${r.id.replace(".", "\\.")} needs the contract tier`));
  assert.equal(out.skipped.some((x) => x.id.startsWith("S1.")), false);
});
