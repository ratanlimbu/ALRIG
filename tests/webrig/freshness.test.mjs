import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { checkFreshness } from "../../plugins/webrig/scripts/freshness.mjs";

function workspace(t, repos, extra = {}) {
  const ws = tempDir("wr-fresh-", t);
  const entries = [];
  for (const [id, files] of Object.entries(repos)) {
    if (files !== null) initRepo(join(ws, id), { ".gitignore": "node_modules/\n", ...files });
    entries.push({ id, path: `../${id}`, tiers: ["api"] });
  }
  const first = Object.keys(repos)[0];
  const profile = { schemaVersion: 1, workspaceRoot: "..", repos: entries, invariants: [], forbidden: [], planned: [], ...extra };
  return openWorkspace(join(ws, first, ".claude", "webrig.json"), profile);
}

const CALL_BAN = (client) => ({ id: "no-host", kind: "call-ban", client, bannedIn: ["api:src/modules/**"] });

test("a stale call-ban client gives profile.stale; a planned one does not", (t) => {
  const ws = workspace(t, { api: { "src/modules/a.ts": "export {};\n" } }, {
    invariants: [CALL_BAN("api:src/bc/gone.ts"), { ...CALL_BAN("api:src/later/client.ts"), id: "later" }],
    planned: ["api:src/later/**"],
  });
  const { fatal, results } = checkFreshness(ws);
  assert.equal(fatal, null);
  assert.equal(results.length, 1, JSON.stringify(results));
  assert.deepEqual(
    { id: results[0].id, status: results[0].status, repo: results[0].repo, evidence: results[0].evidence },
    { id: "profile.stale", status: "UNVERIFIED", repo: "api", evidence: "invariants[0].client" });
  assert.match(results[0].reason, /Run \/webrig:scan/);
});

test("a contract.handlersPath ref that matches no file gives profile.stale", (t) => {
  const ws = workspace(t, { api: { "src/modules/a.ts": "export {};\n" } }, {
    contract: { path: "api:src/modules", handlersPath: ["api:src/modules/**/*.ts", "api:src/routes/**/*.ts"] },
  });
  const { results } = checkFreshness(ws);
  assert.deepEqual(results.map((x) => [x.id, x.repo, x.evidence]), [["profile.stale", "api", "contract.handlersPath[1]"]]);
});

test("the v0.2 check keys are checked for freshness", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "export {};\n" } }, {
    contract: { path: "api:src/gone-contract" },
    errors: { mapPath: "api:src/gone-map.ts", codesPath: "api:src/gone-codes", renderPath: "api:src/gone-render" },
    identity: { keyedCalls: [{ module: "api:src/gone-store.ts", methods: ["get"], keyArg: 0 }], bindingPath: ["api:src/gone-bind/**"] },
    sharedState: { interface: "api:src/gone-iface.ts", contractTests: "api:src/gone.test.ts" },
    legacy: [{ id: "old", paths: ["api:src/gone-legacy/**"] }],
  });
  assert.deepEqual(checkFreshness(ws).results.map((x) => x.evidence).sort(), [
    "contract.path", "errors.codesPath", "errors.mapPath", "errors.renderPath",
    "identity.bindingPath[0]", "identity.keyedCalls[0].module", "legacy[0].paths[0]",
    "sharedState.contractTests", "sharedState.interface",
  ]);
});

test("a newer schema version is fatal with no results", (t) => {
  const ws = workspace(t, { api: { "a.ts": "x\n" } }, { schemaVersion: 2 });
  const r = checkFreshness(ws);
  assert.equal(r.fatal, "This profile was written by a newer WEBRIG (schema 2); update the plugin and run again.");
  assert.deepEqual(r.results, []);
});

test("a missing sibling repo gives profile.stale, not fatal, and its refs are not reported separately", (t) => {
  const ws = workspace(t, { api: { "src/modules/a.ts": "x\n" }, web: null }, {
    invariants: [CALL_BAN("web:src/client.ts")],
  });
  const { fatal, results } = checkFreshness(ws);
  assert.equal(fatal, null);
  assert.equal(results.length, 1, JSON.stringify(results));
  assert.equal(results[0].repo, "web");
  assert.equal(results[0].reason,
    `The profile names repo web, which was not found at ${ws.repos.find((r) => r.id === "web").root}, so its paths are not checked; pass --repo web=<path> or correct the profile.`);
});

test("a planned path that exists now is reported; a ref to an unknown repo is reported once", (t) => {
  const ws = workspace(t, { api: { "src/here/a.ts": "x\n", "src/modules/a.ts": "x\n" } }, {
    planned: ["api:src/here/**"],
    invariants: [CALL_BAN("ghost:src/c.ts"), { id: "b", kind: "call-ban", client: "ghost:src/c.ts", bannedIn: ["tier-name"] }],
  });
  const { results } = checkFreshness(ws);
  assert.equal(results.length, 2, JSON.stringify(results));
  const planned = results.find((r) => r.evidence === "planned[0]");
  assert.match(planned.reason, /exists now; remove it from planned\.$/);
  const ghost = results.find((r) => r.repo === null);
  assert.equal(ghost.reason, "Path ghost:src/c.ts names repo ghost, which is not in the profile. Run /webrig:scan or correct the path.");
});

test("specs.dir, string-or-array keys and tier names in .in are handled", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "x\n" } }, {
    specs: { dir: "api:docs/specs" },
    forbidden: [{ id: "f", pattern: "x", in: ["api", "api:src/nope/**"] }],
  });
  const { results } = checkFreshness(ws);
  assert.deepEqual(results.map((r) => r.evidence).sort(), ["forbidden[0].in[1]", "specs.dir"]);
});

test("a schemaVersion that is missing or not an integer is profile.stale, not fatal", (t) => {
  for (const [value, shown] of [[undefined, "missing"], ["1", "\"1\""], [1.5, "1.5"]]) {
    const ws = workspace(t, { api: { "a.ts": "x\n" } }, { schemaVersion: value });
    const { fatal, results } = checkFreshness(ws);
    assert.equal(fatal, null, String(value));
    assert.deepEqual(results.map((r) => [r.id, r.status, r.evidence]), [["profile.stale", "UNVERIFIED", "schemaVersion"]]);
    assert.equal(results[0].reason,
      `The profile's schemaVersion is ${shown}, not a schema number, so it is read as schema 1; set it to 1 or run /webrig:scan.`);
  }
});

test("a ref written with a leading ./ is not stale", (t) => {
  const ws = workspace(t, { api: { "src/a.ts": "x\n" } }, {
    forbidden: [{ id: "f", rule: "r", pattern: "x", in: ["api:./src/**"] }],
  });
  assert.deepEqual(checkFreshness(ws).results, []);
});
