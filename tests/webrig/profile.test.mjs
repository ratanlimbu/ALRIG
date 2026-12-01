import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rmSync, realpathSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tempDir, writeTree, initRepo, commitAll } from "./helpers.mjs";
import {
  parseProfileText, loadProfile, openWorkspace, parseRef, filesForRef, filesForTier, isPlanned, validateRules,
  DEFAULTS, SUPPORTED_SCHEMA,
} from "../../plugins/webrig/scripts/lib/profile.mjs";
import { listRepoFiles, clearFileCache, isSourceFile, readText, SOURCE_EXTENSIONS } from "../../plugins/webrig/scripts/lib/files.mjs";

test("BOM is stripped and defaults merge", () => {
  const { profile, error } = parseProfileText('\uFEFF{"schemaVersion":1}');
  assert.equal(error, null);
  assert.equal(profile.ci.failOn, "new");
  assert.equal(profile.policy.maxSlices, 6);
  assert.equal(SUPPORTED_SCHEMA, 1);
  assert.deepEqual(profile.secrets, { files: [] });
  assert.deepEqual(profile.tests, { simulator: null, e2e: null, load: null });
  assert.equal(DEFAULTS.policy.requireTests, "checks");
});

test("trailing comma gives a positioned error", () => {
  const r = parseProfileText('{"a":1,}');
  assert.equal(r.profile, null);
  assert.equal(r.error,
    "The profile is not valid JSON at line 1, column 8 (expected double-quoted property name); correct it and run again.");
});

test("multi-line error position, stated once", () => {
  const r = parseProfileText('{\n  "a": 1,\n  x\n}');
  assert.match(r.error, /line 3, column 3 /);
  assert.equal(r.error.match(/line/g).length, 1);
  assert.doesNotMatch(r.error, /position/);
});

test("a JSON error quotes no profile text", () => {
  for (const text of ['{"a": tru}', ""]) {
    const r = parseProfileText(text);
    assert.equal(r.profile, null);
    assert.match(r.error, /^The profile is not valid JSON \([^)]+\); correct it and run again\.$/, r.error);
    assert.doesNotMatch(r.error, /tru\}|position/);
  }
});

test("comments are rejected", () => {
  const r = parseProfileText("{ // c\n}");
  assert.equal(r.profile, null);
  assert.ok(r.error);
});

test("partial policy keeps other defaults", () => {
  const { profile } = parseProfileText('{"policy":{"quickMaxFiles":5}}');
  assert.equal(profile.policy.quickMaxFiles, 5);
  assert.equal(profile.policy.maxSlices, 6);
});

test("non-object JSON is an error", () => {
  assert.equal(parseProfileText("[1]").error, "The profile is not a JSON object; make its top level an object and run again.");
});

function layout(t) {
  const ws = tempDir("webrig-ws-", t);
  writeTree(ws, {
    "api/.claude/webrig.json": JSON.stringify({
      schemaVersion: 1,
      repos: [{ id: "api", path: ".", tiers: ["api", "spa"], tierPaths: { spa: "apps/web" } }, { id: "web", path: "../web", readOnly: true }],
      planned: ["api:src/future/**", "api:docs"],
    }),
    "api/src/a.ts": "x", "api/src/a.js": "x", "api/src/sub/b.ts": "x", "api/apps/web/c.ts": "x", "api/other/d.ts": "x",
  });
  return ws;
}

test("openWorkspace resolves repos and exists", (t) => {
  const ws = layout(t);
  const p = join(ws, "api", ".claude", "webrig.json");
  const { profile } = loadProfile(p);
  const w = openWorkspace(p, profile);
  assert.equal(w.profileRepoRoot, join(ws, "api"));
  assert.equal(w.repos.find((r) => r.id === "web").root, join(ws, "web"));
  assert.equal(w.repos.find((r) => r.id === "web").exists, false);
  assert.equal(w.repos.find((r) => r.id === "web").readOnly, true);
  assert.equal(w.repos.find((r) => r.id === "api").exists, true);
  assert.equal(w.workspaceRoot, join(ws, "api"));
  const w2 = openWorkspace(p, profile, { repoOverrides: { web: ws } });
  assert.equal(w2.repos.find((r) => r.id === "web").root, ws);
  assert.equal(w2.repos.find((r) => r.id === "web").exists, true);
});

test("openWorkspace from a linked worktree anchors secrets at the main checkout; repo roots stay in the worktree", (t) => {
  const ws = tempDir("webrig-ws-", t);
  const app = join(ws, "app");
  initRepo(app, { ".claude/webrig.json": JSON.stringify({ schemaVersion: 1, workspaceRoot: "..",
    repos: [{ id: "app", path: "." }, { id: "web", path: "../web" }] }) });
  const tree = join(app, ".claude", "worktrees", "w1");
  execFileSync("git", ["worktree", "add", "-q", "--detach", tree, "main"], { cwd: app, stdio: "ignore" });
  t.after(() => { try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: app, stdio: "ignore" }); } catch { /* temp */ } });
  const p = join(tree, ".claude", "webrig.json");
  const w = openWorkspace(p, loadProfile(p).profile);
  const mainWs = realpathSync.native(ws);
  assert.equal(w.workspaceRoot, mainWs);
  assert.equal(w.runtimeWorkspaceRoot, join(app, ".claude", "worktrees"));
  assert.equal(w.profileRepoRoot, tree);
  assert.equal(w.repos.find((r) => r.id === "app").root, tree);
  assert.equal(w.repos.find((r) => r.id === "app").naturalRoot, join(mainWs, "app"));
  assert.equal(w.repos.find((r) => r.id === "app").runtimeNaturalRoot, tree);
  assert.equal(w.repos.find((r) => r.id === "web").root, join(app, ".claude", "worktrees", "web"));
  assert.equal(w.repos.find((r) => r.id === "web").naturalRoot, join(mainWs, "web"));
  // From the main checkout itself nothing differs.
  const m = openWorkspace(join(app, ".claude", "webrig.json"), loadProfile(p).profile);
  assert.equal(m.workspaceRoot, ws);
  assert.equal(m.runtimeWorkspaceRoot, ws);
  assert.equal(m.repos.find((r) => r.id === "app").naturalRoot, app);
});

test("loadProfile reports a missing or unreadable file without an error code", (t) => {
  const dir = tempDir("webrig-x-", t);
  const r = loadProfile(join(dir, "nope.json"));
  assert.equal(r.profile, null);
  assert.equal(r.error, `No profile was found at ${join(dir, "nope.json")}; check the path or run /webrig:scan to create one.`);
  assert.equal(loadProfile(dir).error, `The profile at ${dir} cannot be read; check that it is a readable file.`);
});

test("parseRef", () => {
  assert.deepEqual(parseRef("api:src/**/*.ts"), { repoId: "api", glob: "src/**/*.ts" });
  assert.throws(() => parseRef("C:/x"), /has no repo id/);
  assert.throws(() => parseRef("nocolon"), /has no repo id/);
});

test("filesForRef and filesForTier", (t) => {
  const ws = layout(t);
  const p = join(ws, "api", ".claude", "webrig.json");
  const w = openWorkspace(p, loadProfile(p).profile);
  const dir = filesForRef(w, "api:src").files.sort();
  assert.deepEqual(dir, ["src/a.js", "src/a.ts", "src/sub/b.ts"]);
  const ts = filesForRef(w, "api:src/**/*.ts").files;
  assert.ok(!ts.includes("src/a.js") && ts.includes("src/a.ts"));
  assert.deepEqual(filesForRef(w, "web:x").files, []);
  assert.throws(() => filesForRef(w, "zzz:x"), /Repo "zzz" is not in the profile\./);
  const tier = filesForTier(w, "spa");
  const api = tier.find((x) => x.repo.id === "api");
  assert.deepEqual(api.files, ["apps/web/c.ts"]);
  assert.ok(api.files.every((f) => f.startsWith("apps/web")));
  assert.deepEqual(tier.map((x) => x.repo.id), ["api"]);
  assert.deepEqual(filesForTier(w, "nothing"), []);
  const api2 = filesForTier(w, "api");
  assert.deepEqual(api2.map((x) => x.repo.id), ["api"]);
  assert.equal(api2[0].files.length >= 5, true);
});

test("isPlanned", (t) => {
  const ws = layout(t);
  const p = join(ws, "api", ".claude", "webrig.json");
  const w = openWorkspace(p, loadProfile(p).profile);
  assert.ok(isPlanned(w, "api", "src/future/x.ts"));
  assert.ok(isPlanned(w, "api", "docs/a/b.md"));
  assert.ok(!isPlanned(w, "api", "src/a.ts"));
  assert.ok(!isPlanned(w, "web", "src/future/x.ts"));
});

test("listRepoFiles in git: ignores ignored, includes untracked", (t) => {
  const r = tempDir("webrig-git-", t);
  initRepo(r, { ".gitignore": "dist/\n", "a.ts": "x", "dist/x.js": "x" });
  writeTree(r, { "new.ts": "x" });
  clearFileCache();
  const f = listRepoFiles(r);
  assert.ok(f.includes("new.ts") && f.includes("a.ts"));
  assert.ok(!f.includes("dist/x.js"));
  commitAll(r, "more");
});

test("listRepoFiles walks a non-git dir and skips junk", (t) => {
  const r = tempDir("webrig-nogit-", t);
  writeTree(r, { "a/b.ts": "x", "node_modules/m.js": "x", "dist/d.js": "x", "build/b.js": "x", ".git/h": "x" });
  clearFileCache();
  assert.deepEqual(listRepoFiles(r), ["a/b.ts"]);
});

test("isSourceFile and readText", (t) => {
  assert.ok(SOURCE_EXTENSIONS.includes(".mts"));
  assert.ok(isSourceFile("a/b.TSX") === true);
  assert.ok(!isSourceFile("a.json"));
  const r = tempDir("webrig-rt-", t);
  writeTree(r, { "a.txt": "hi" });
  assert.equal(readText(join(r, "a.txt")), "hi");
  assert.equal(readText(join(r, "missing")), null);
  writeTree(r, { "big.txt": "x".repeat(2 * 1024 * 1024 + 1) });
  assert.equal(readText(join(r, "big.txt")), null);
});

test("listRepoFiles returns a copy and omits tracked files deleted from disk", (t) => {
  const r = tempDir("webrig-del-", t);
  initRepo(r, { "a.ts": "x", "b.ts": "x" });
  rmSync(join(r, "b.ts"));
  clearFileCache();
  const f = listRepoFiles(r);
  assert.deepEqual(f, ["a.ts"]);
  f.push("junk.ts");
  assert.deepEqual(listRepoFiles(r), ["a.ts"]);
});

test("validateRules: a well-formed rule set has no problems", () => {
  const profile = {
    repos: [{ id: "api", path: "." }],
    invariants: [
      { id: "a", source: "D1", kind: "import-ban", module: "redis", allowedIn: ["api:src/x.ts"] },
      { id: "b", source: "D2", kind: "call-ban", client: "api:src/c.ts", bannedIn: ["api:src/m/**"] },
      { id: "c", source: "D3", kind: "pattern-ban", pattern: "mock", in: ["spa"], exceptIn: ["api:t/**"] },
      { id: "d", source: "D4", kind: "call-budget", plane: "host", perRequest: 0, command: null },
      { id: "e", source: "D5", kind: "review", rule: "Headers only select." },
      { id: "f", source: "D6", kind: "command", repo: "api", command: "npm test" },
      { id: "h", source: "D7", kind: "import-ban", module: "node:fs/promises", allowedIn: [] },
      { id: "l", source: "D8", kind: "import-ban", module: "npm:lodash/fp", allowedIn: [] },
      { id: "m", source: "D9", kind: "call-ban", client: "jsr:@std/path", bannedIn: [] },
    ],
    forbidden: [{ id: "g", rule: "No host.", pattern: "host\.com", in: ["spa"] }],
  };
  assert.deepEqual(validateRules(profile), { blocking: [], advisory: [] });
  assert.deepEqual(validateRules({ invariants: [], forbidden: [] }), { blocking: [], advisory: [] });
});

test("validateRules names each malformed key; a missing source is advisory", () => {
  const { blocking, advisory } = validateRules({
    repos: [{ id: "api", path: "." }],
    invariants: [
      { id: "a", source: "D1", kind: "import-ban", module: 5, allowedIn: [] },
      { id: "b", kind: "pattern-ban", pattern: "([", in: ["spa"] },
      { id: "c", source: "D3", kind: "bogus" },
      { id: "d", source: "D4", kind: "call-ban", client: "no-repo", bannedIn: "api:x" },
      { id: "e", source: "D5", kind: "command", command: "x" },
      { id: "i", source: "D6", kind: "pattern-ban", pattern: "q*", in: ["spa"] },
      { id: "j", source: "D7", kind: "import-ban", module: "web:src/db.ts", allowedIn: [] },
      { id: "k", source: "D8", kind: "call-ban", client: "web:src/host.ts", bannedIn: [] },
    ],
    forbidden: [{ rule: "r", pattern: "x", in: ["spa"] }, { id: "f", rule: "r", pattern: "(", in: ["spa"] }],
  });
  for (const want of [
    "invariants[0].module must be a non-empty string",
    "invariants[1].pattern is not a valid regular expression",
    "invariants[3].client must be written as repoId:path",
    "invariants[3].bannedIn must be a list of strings",
    "invariants[4].repo must be a non-empty string",
    "invariants[5].pattern matches empty text",
    "invariants[6].module names an unknown repo",
    "invariants[7].client names an unknown repo",
    "forbidden[0].id must be a non-empty string",
    "forbidden[1].pattern is not a valid regular expression",
  ]) assert.ok(blocking.includes(want), `${want} not in ${JSON.stringify(blocking)}`);
  assert.ok(blocking.some((p) => p.startsWith("invariants[2].kind must be one of")));
  assert.deepEqual(advisory, ["invariants[1].source must be a non-empty string"]);
  assert.ok(!blocking.some((p) => p.includes(".source")));
  assert.deepEqual(validateRules({ invariants: {}, forbidden: [] }).blocking, ["invariants must be a list"]);
});
