import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, appendFileSync, symlinkSync } from "node:fs";
import { tempDir, writeTree, initRepo, commitAll, runNode, materialise, PLUGIN } from "./helpers.mjs";
import { PART_IDS } from "../../plugins/webrig/scripts/lib/part-ids.mjs";

const RUNNER = join(PLUGIN, "scripts", "static-runner.mjs");
const IGNORE = { ".gitignore": "node_modules/\n" };
const REDIS = "import { createClient } from \"redis\";\n";
const REDIS_BAN = { id: "redis-iface", source: "D17", kind: "import-ban", module: "redis",
  allowedIn: ["api:src/shared/redis-store.ts"] };
const CONSOLE_BAN = { id: "no-console", source: "D21", kind: "pattern-ban", pattern: "console\\.log\\(", in: ["api:src/**"] };

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com",
  "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const writeProfile = (root, profile) => writeTree(root, { ".claude/webrig.json": JSON.stringify(profile, null, 2) });

/** An api repo on main with an existing redis import violation, then checked out on a feature branch. */
function project(t, { invariants = [REDIS_BAN], repos = null, withProfile = true } = {}) {
  const ws = tempDir("wr-run-", t);
  const api = join(ws, "api");
  const profile = { schemaVersion: 1, repos: repos ?? [{ id: "api", path: ".", tiers: ["api"] }],
    invariants, forbidden: [], ci: { format: "json" } };
  initRepo(api, {
    ...IGNORE,
    ...(withProfile ? { ".claude/webrig.json": JSON.stringify(profile, null, 2) } : {}),
    "src/shared/redis-store.ts": REDIS,
    "src/old.ts": REDIS + "export const a = 1;\n",
  });
  git(api, "checkout", "-q", "-b", "feature");
  return { ws, api, profile, profilePath: join(api, ".claude", "webrig.json") };
}

function run(profilePath, args = [], opts = {}) {
  const r = runNode(RUNNER, ["--profile", profilePath, ...args], opts);
  let out = null;
  if (r.code !== 2) {
    try { out = JSON.parse(r.stdout); } catch { assert.fail(`stdout is not JSON (exit ${r.code}): ${r.stdout}\n${r.stderr}`); }
  }
  return { ...r, out };
}

const byId = (out, id) => out.results.filter((x) => x.id === id);
const fails = (out, id) => byId(out, id).filter((x) => x.status === "FAIL");

test("an existing violation with an unrelated change is not new: exit 0", (t) => {
  const p = project(t);
  writeTree(p.api, { "src/unrelated.ts": "export const b = 2;\n" });
  commitAll(p.api, "unrelated");
  const r = run(p.profilePath);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.schemaVersion, 1);
  assert.equal(r.out.mode, "diff");
  assert.match(r.out.bases.api, /^[0-9a-f]{40}$/);
  const f = fails(r.out, "invariant.redis-iface");
  assert.deepEqual(f.map((x) => [x.file, x.new]), [["src/old.ts", false]]);
});

test("a second violation in a new file is new: exit 1", (t) => {
  const p = project(t);
  writeTree(p.api, { "src/b.ts": REDIS });
  commitAll(p.api, "second");
  const r = run(p.profilePath);
  assert.equal(r.code, 1, r.stderr);
  const f = fails(r.out, "invariant.redis-iface");
  assert.deepEqual(f.map((x) => [x.file, x.new]).sort(), [["src/b.ts", true], ["src/old.ts", false]]);
});

test("renaming the violating file keeps it existing: exit 0", (t) => {
  const p = project(t);
  git(p.api, "mv", "src/old.ts", "src/renamed.ts");
  commitAll(p.api, "rename");
  const r = run(p.profilePath);
  assert.equal(r.code, 0, JSON.stringify(r.out?.results));
  assert.deepEqual(fails(r.out, "invariant.redis-iface").map((x) => [x.file, x.new]), [["src/renamed.ts", false]]);
});

test("accepting the new violation and dropping an invariant is profile.changed; the base rules still apply", (t) => {
  const p = project(t, { invariants: [REDIS_BAN, CONSOLE_BAN] });
  writeTree(p.api, { "src/b.ts": REDIS + "console.log(1);\n" });
  commitAll(p.api, "violations");
  const first = run(p.profilePath);
  const fp = fails(first.out, "invariant.redis-iface").find((x) => x.file === "src/b.ts").fingerprint;
  writeProfile(p.api, { ...p.profile, invariants: [REDIS_BAN],
    accepted: [{ fingerprint: fp, check: "invariant.redis-iface", reason: "Reviewed.", source: "R1" }] });
  commitAll(p.api, "loosen the profile");
  const r = run(p.profilePath);
  assert.equal(r.code, 1, r.stderr);
  const changed = byId(r.out, "profile.changed");
  assert.equal(changed.length, 1);
  assert.equal(changed[0].status, "FAIL");
  assert.equal(changed[0].new, true);
  assert.equal(changed[0].file, null);
  assert.match(changed[0].reason, /accepted/);
  assert.match(changed[0].reason, /invariants/);
  assert.doesNotMatch(changed[0].reason, /\bci\b|secrets|forbidden/);
  const redis = fails(r.out, "invariant.redis-iface").find((x) => x.file === "src/b.ts");
  assert.deepEqual([redis.new, redis.accepted], [true, false]);
  assert.deepEqual(fails(r.out, "invariant.no-console").map((x) => [x.file, x.new]), [["src/b.ts", true]]);
});

test("the adoption PR (no profile at the base) uses the head rules and is not profile.changed", (t) => {
  const p = project(t, { withProfile: false });
  writeProfile(p.api, p.profile);
  commitAll(p.api, "adopt webrig");
  const r = run(p.profilePath);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(byId(r.out, "profile.changed").length, 0);
  assert.deepEqual(fails(r.out, "invariant.redis-iface").map((x) => [x.file, x.new]), [["src/old.ts", false]]);
});

test("a missing sibling repo is one profile.stale, not exit 2", (t) => {
  const p = project(t, { repos: [{ id: "api", path: ".", tiers: ["api"] }, { id: "web", path: "../web", tiers: ["spa"] }] });
  const r = run(p.profilePath);
  assert.equal(r.code, 0, r.stderr);
  const stale = byId(r.out, "profile.stale");
  assert.equal(stale.length, 1, JSON.stringify(stale));
  assert.equal(stale[0].repo, "web");
  assert.equal(stale[0].status, "UNVERIFIED");
});

test("--repo resolves the sibling", (t) => {
  const p = project(t, { repos: [{ id: "api", path: ".", tiers: ["api"] }, { id: "web", path: "../web", tiers: ["spa"] }] });
  const web = join(p.ws, "elsewhere", "web");
  initRepo(web, { ...IGNORE, "src/app.ts": "export const app = 1;\n" });
  const r = run(p.profilePath, ["--repo", `web=${web}`]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(byId(r.out, "profile.stale").length, 0);
  assert.match(r.out.bases.web, /^[0-9a-f]{40}$/);
});

test("--ref checks a sibling out at a paired branch and removes its worktree", (t) => {
  const web = (id) => ({ id: "web-console", source: "D22", kind: "pattern-ban", pattern: "console\\.log\\(", in: [`${id}:src/**`] });
  const p = project(t, { invariants: [REDIS_BAN, web("web")],
    repos: [{ id: "api", path: ".", tiers: ["api"] }, { id: "web", path: "../web", tiers: ["spa"] }] });
  const webRoot = join(p.ws, "web");
  initRepo(webRoot, { ...IGNORE, "src/app.ts": "export const app = 1;\n" });
  git(webRoot, "checkout", "-q", "-b", "paired");
  writeTree(webRoot, { "src/app.ts": "console.log(1);\n" });
  commitAll(webRoot, "paired change");
  git(webRoot, "checkout", "-q", "main");
  const r = run(p.profilePath, ["--ref", "web=paired"]);
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(fails(r.out, "invariant.web-console").map((x) => [x.repo, x.file, x.line, x.new]),
    [["web", "src/app.ts", 1, true]]);
  const sarif = JSON.parse(runNode(RUNNER, ["--profile", p.profilePath, "--ref", "web=paired", "--format", "sarif"]).stdout).runs[0];
  const hit = sarif.results.find((x) => x.ruleId === "invariant.web-console");
  assert.deepEqual(hit.locations[0].physicalLocation.artifactLocation, { uri: "src/app.ts", uriBaseId: "web" });
  assert.deepEqual(sarif.originalUriBaseIds, { web: { description: { text: "Repository web" } } });
  assert.equal(git(webRoot, "worktree", "list").split("\n").length, 1);
});

test("after the run git worktree list shows one entry and the temp directory is empty", (t) => {
  const p = project(t);
  writeTree(p.api, { "src/b.ts": REDIS });
  commitAll(p.api, "second");
  const tmp = tempDir("wr-tmp-", t);
  const r = run(p.profilePath, [], { env: { TMP: tmp, TEMP: tmp, TMPDIR: tmp } });
  assert.equal(r.code, 1, r.stderr);
  assert.ok(r.out.bases.api);
  assert.equal(git(p.api, "worktree", "list").split("\n").length, 1);
  assert.deepEqual(readdirSync(tmp), []);
  // A run that stops on an error after a worktree was added cleans up too.
  const bad = run(p.profilePath, ["--format", "json", "--out", join(p.profilePath, "x", "report.json")], { env: { TMP: tmp, TEMP: tmp, TMPDIR: tmp } });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /cannot be written/);
  assert.equal(git(p.api, "worktree", "list").split("\n").length, 1);
  assert.deepEqual(readdirSync(tmp), []);
});

test("a shallow clone gives runner.no-base and its findings count as new", (t) => {
  const p = project(t);
  const clone = join(p.ws, "clone");
  git(p.ws, "clone", "-q", "--depth", "1", pathToFileURL(p.api).href, clone);
  const r = run(join(clone, ".claude", "webrig.json"));
  assert.equal(r.code, 1, r.stderr);
  const nb = byId(r.out, "runner.no-base");
  assert.deepEqual(nb.map((x) => [x.status, x.repo, x.new]), [["UNVERIFIED", "api", true]]);
  assert.deepEqual(fails(r.out, "invariant.redis-iface").map((x) => [x.file, x.new]), [["src/old.ts", true]]);
  assert.deepEqual(r.out.bases, {});
});

test("audit: an existing FAIL exits 1; accepted, it exits 0", (t) => {
  const p = project(t);
  const r = run(p.profilePath, ["--mode", "audit"]);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.out.mode, "audit");
  const f = fails(r.out, "invariant.redis-iface");
  assert.deepEqual(f.map((x) => [x.file, x.new, x.accepted]), [["src/old.ts", true, false]]);
  writeProfile(p.api, { ...p.profile, accepted: [{ fingerprint: f[0].fingerprint, check: f[0].id, reason: "Known.", source: "R2" }] });
  const r2 = run(p.profilePath, ["--mode", "audit"]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(fails(r2.out, "invariant.redis-iface")[0].accepted, true);
});

test("a JSON syntax error in the profile exits 2 with line and column on stderr", (t) => {
  const p = project(t);
  writeFileSync(p.profilePath, "{\n  \"schemaVersion\": 1,\n  x\n}\n");
  const r = run(p.profilePath);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /line 3, column 3/);
});

test("a missing profile and a profile repo that is not a git repository exit 2", (t) => {
  const p = project(t);
  const missing = run(join(p.ws, "nope", ".claude", "webrig.json"));
  assert.equal(missing.code, 2);
  assert.doesNotMatch(missing.stderr, /ENOENT/);
  const plain = join(p.ws, "plain");
  mkdirSync(plain);
  writeProfile(plain, p.profile);
  const r = run(join(plain, ".claude", "webrig.json"));
  assert.equal(r.code, 2);
  assert.equal(missing.stderr.trim(),
    `No profile was found at ${join(p.ws, "nope", ".claude", "webrig.json")}; check the path or run /webrig:scan to create one.`);
  assert.equal(r.stderr.trim(),
    `The profile's repository ${plain} is not a git repository; run the runner on a git checkout of it.`);
});

// A stub TypeScript that sees an import the text parser does not: a /*redis*/ marker.
const STUB_TS = {
  "node_modules/typescript/package.json": JSON.stringify({ name: "typescript", version: "0.0.0", main: "index.js" }),
  "node_modules/typescript/index.js": [
    "exports.preProcessFile = (src) => {",
    "  const importedFiles = [];",
    "  for (const m of src.matchAll(/\\/\\*redis\\*\\/|\"redis\"/g)) {",
    "    importedFiles.push({ fileName: \"redis\", pos: m.index + (m[0].startsWith('\"') ? 1 : 0) });",
    "  }",
    "  return { importedFiles };",
    "};",
    "exports.resolveModuleName = () => ({ resolvedModule: undefined });",
    "exports.sys = { fileExists: () => false, readFile: () => undefined };",
    "exports.ModuleResolutionKind = { NodeJs: 2 };",
    "exports.createModuleResolutionCache = () => undefined;",
    "",
  ].join("\n"),
};

test("the base run resolves modules through the head's node_modules, which survives the run", (t) => {
  const p = project(t);
  git(p.api, "checkout", "-q", "main");
  writeTree(p.api, { "src/legacy.ts": "/*redis*/ export const legacy = 1;\n" });
  commitAll(p.api, "legacy on main");
  git(p.api, "checkout", "-q", "-B", "feature");
  writeTree(p.api, STUB_TS); // git-ignored, so the base worktree has no node_modules of its own
  writeTree(p.api, { "src/unrelated.ts": "export const b = 2;\n" });
  commitAll(p.api, "unrelated");
  const r = run(p.profilePath);
  assert.equal(r.code, 0, JSON.stringify(r.out?.results.filter((x) => x.new)));
  assert.equal(byId(r.out, "runner.no-typescript").length, 0);
  assert.deepEqual(fails(r.out, "invariant.redis-iface").map((x) => [x.file, x.new]).sort(),
    [["src/legacy.ts", false], ["src/old.ts", false]]);
  assert.ok(existsSync(join(p.api, "node_modules", "typescript", "index.js")), "the head's node_modules is intact");
  assert.equal(git(p.api, "worktree", "list").split("\n").length, 1);
});

test("a shallow clone whose head accepts a finding still fails: the profile rules cannot be checked", (t) => {
  const p = project(t);
  const clone = join(p.ws, "clone");
  git(p.ws, "clone", "-q", "--depth", "1", pathToFileURL(p.api).href, clone);
  const audit = run(join(clone, ".claude", "webrig.json"), ["--mode", "audit"]);
  const f = fails(audit.out, "invariant.redis-iface")[0];
  writeProfile(clone, { ...p.profile, ci: { format: "json", failOnUnverified: false },
    accepted: [{ fingerprint: f.fingerprint, check: f.id, reason: "Known.", source: "R3" }] });
  const r = run(join(clone, ".claude", "webrig.json"));
  assert.equal(r.code, 1, JSON.stringify(r.out.results));
  const nb = byId(r.out, "runner.no-base");
  assert.equal(nb.length, 1);
  assert.deepEqual([nb[0].repo, nb[0].status, nb[0].new, nb[0].accepted], ["api", "UNVERIFIED", true, false]);
  assert.match(nb[0].reason, /^Repo api is a shallow clone, so the profile rules cannot be checked against a base; /);
});

test("an unparsable base profile is profile.changed and the head rules apply", (t) => {
  const p = project(t);
  writeFileSync(p.profilePath, "{ \"schemaVersion\": 1, }\n");
  commitAll(p.api, "break the profile");
  git(p.api, "checkout", "-q", "-b", "fix");
  writeProfile(p.api, p.profile);
  commitAll(p.api, "fix the profile");
  // The base is the broken commit: compare against it explicitly.
  const base = git(p.api, "rev-parse", "feature");
  const r = run(p.profilePath, ["--base", `api=${base}`]);
  assert.equal(r.code, 1, r.stderr);
  const changed = byId(r.out, "profile.changed");
  assert.equal(changed.length, 1);
  assert.equal(changed[0].status, "FAIL");
  assert.match(changed[0].reason, /^The base profile cannot be parsed/);
  assert.deepEqual(fails(r.out, "invariant.redis-iface").map((x) => [x.file, x.new]), [["src/old.ts", false]]);
});

test("--ref on the profile's own repo exits 2", (t) => {
  const p = project(t);
  const r = run(p.profilePath, ["--ref", "api=main"]);
  assert.equal(r.code, 2);
  assert.equal(r.stderr.trim(), "--ref cannot name the profile's own repo api; check out that branch instead and run again.");
});

test("a value given to --invariants exits 2 with its own message", (t) => {
  const p = project(t);
  const r = run(p.profilePath, ["--invariants=true"]);
  assert.equal(r.code, 2);
  assert.equal(r.stderr.trim(), "Option --invariants does not take a value; remove \"=…\" and run again.");
});

test("--checks S1 lists each unbuilt S1 part as skipped and skips invariants unless --invariants", (t) => {
  const p = project(t);
  const r = run(p.profilePath, ["--checks", "S1"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.results.filter((x) => x.id.startsWith("S1.")).length, 0);
  const s1 = PART_IDS.filter((id) => id.startsWith("S1."));
  assert.deepEqual(r.out.skipped.map((x) => x.id), s1);
  assert.equal(r.out.skipped.find((x) => x.id === "S1.schemas").reason, "S1.schemas is judged and arrives with review in WEBRIG v0.2.");
  assert.equal(byId(r.out, "invariant.redis-iface").length, 0);
  const both = run(p.profilePath, ["--checks", "S1", "--invariants"]);
  assert.equal(byId(both.out, "invariant.redis-iface").length, 1);
  const plain = run(p.profilePath);
  // The default run takes every registered part: S3.message-text reads only the api tier and passes;
  // S4.isolation and S4.binding read the api tier and name their unset identity keys, and S5.interface and S5.contract-tests name their unset sharedState keys; the S1 parts
  // read the contract tier and S3.render and S4.spa the spa tier, which no repo profiles.
  assert.deepEqual(plain.out.results.filter((x) => /^S\d\./.test(x.id)).map((x) => [x.id, x.status, x.reason.split(" is not set")[0]]), [
    ["S3.message-text", "PASS", "No error handling matches on message text."],
    ["S4.isolation", "UNVERIFIED", "UNVERIFIED (needs spec): identity.keyedCalls"],
    ["S4.binding", "UNVERIFIED", "UNVERIFIED (needs spec): identity.bindingPath"],
    ["S5.interface", "UNVERIFIED", "UNVERIFIED (needs spec): sharedState.interface"],
    ["S5.contract-tests", "UNVERIFIED", "UNVERIFIED (needs spec): sharedState.contractTests"],
  ]);
  assert.deepEqual(plain.out.skipped, [
    ...["S1.handlers", "S1.legacy", "S1.breaking", "S1.expand-contract"]
      .map((id) => ({ id, reason: `${id} does not apply because no repo profiles the contract tier.` })),
    { id: "S3.render", reason: "S3.render does not apply because no repo profiles the spa tier." },
    { id: "S4.spa", reason: "S4.spa does not apply because no repo profiles the spa tier." },
  ]);
});

test("--checks S1 on the integration shape exits 0 and lists the S1 parts as skipped", (t) => {
  const p = project(t);
  writeProfile(p.api, { ...p.profile, shape: "integration" });
  commitAll(p.api, "integration shape");
  for (const mode of ["diff", "audit"]) {
    const r = run(p.profilePath, ["--checks", "S1", "--mode", mode]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.out.skipped, PART_IDS.filter((id) => id.startsWith("S1."))
      .map((id) => ({ id, reason: "S1 does not apply to the integration shape." })));
    assert.equal(r.out.results.filter((x) => x.id.startsWith("S1.")).length, 0);
  }
});

test("an unknown check name or option exits 2", (t) => {
  const p = project(t);
  const r = run(p.profilePath, ["--checks", "S1,S10"]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /S10/);
  assert.equal(run(p.profilePath, ["--nope"]).code, 2);
  assert.equal(run(p.profilePath, ["--mode", "full"]).code, 2);
  assert.equal(run(p.profilePath, ["--base", "zzz=abc"]).code, 2);
});

test("--format sarif parses and has runs[0].results located at the profile", (t) => {
  const p = project(t);
  writeTree(p.api, { "src/b.ts": REDIS });
  commitAll(p.api, "second");
  const r = runNode(RUNNER, ["--profile", p.profilePath, "--format", "sarif"]);
  assert.equal(r.code, 1, r.stderr);
  const sarif = JSON.parse(r.stdout);
  assert.equal(sarif.version, "2.1.0");
  assert.ok(Array.isArray(sarif.runs[0].results));
  const err = sarif.runs[0].results.find((x) => x.level === "error");
  assert.deepEqual(err.locations[0].physicalLocation.artifactLocation, { uri: "src/b.ts" });
  const located = sarif.runs[0].results.find((x) => x.ruleId === "runner.no-typescript");
  assert.equal(located.locations[0].physicalLocation.artifactLocation.uri, ".claude/webrig.json");
});

test("--out writes the report to a file", (t) => {
  const p = project(t);
  const file = join(p.ws, "out", "report.json");
  const r = runNode(RUNNER, ["--profile", p.profilePath, "--out", file]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "");
  const out = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(out.mode, "diff");
});


// ---------------------------------------------------------------- secrets.files wherever a repo is checked out

// A value built by concatenation that neither redact() nor the forbidden pattern hides.
const LEAK = "VALUE" + "-LEAK-" + "q7w8e9";
const PROD = "config/prod.json";
const PROD_TEXT = "{ \"url\": \"https://x.dynamics.com\", \"token\": \"" + LEAK + "\" }\n";

/** api (profile repo) and web (spa tier) under one workspace; web/config/prod.json is a profiled secret file. */
function secretProject(t) {
  const ws = tempDir("wr-sec-", t);
  const api = join(ws, "api");
  const profile = { schemaVersion: 1, workspaceRoot: "..",
    repos: [{ id: "api", path: ".", tiers: ["api"] }, { id: "web", path: "../web", tiers: ["spa"] }],
    invariants: [], ci: { format: "json" }, secrets: { files: [`web/${PROD}`] },
    forbidden: [{ id: "no-dyn", rule: "The browser never calls Dynamics.", pattern: "dynamics[.]com", in: ["spa"] }] };
  initRepo(api, { ...IGNORE, ".claude/webrig.json": JSON.stringify(profile, null, 2), "src/a.ts": "export const a = 1;\n" });
  git(api, "checkout", "-q", "-b", "feature");
  return { ws, api, profile, profilePath: join(api, ".claude", "webrig.json") };
}

/** Runs the runner in both formats and checks the value never appears and prod.json is never scanned. */
function assertNoLeak(profilePath, args) {
  for (const format of ["json", "sarif"]) {
    const r = runNode(RUNNER, ["--profile", profilePath, "--format", format, ...args]);
    assert.notEqual(r.code, 2, r.stderr);
    assert.ok(!r.stdout.includes(LEAK), `${format} output holds the secret value`);
    assert.ok(!r.stderr.includes(LEAK), `${format} stderr holds the secret value`);
    const out = JSON.parse(r.stdout);
    const hits = format === "json"
      ? out.results.filter((x) => x.id === "forbidden.no-dyn" && x.file === PROD)
      : out.runs[0].results.filter((x) => x.ruleId === "forbidden.no-dyn");
    assert.deepEqual(hits, [], `${format}: the secret file was scanned`);
  }
}

test("secrets.files applies to a sibling passed with --repo", (t) => {
  const p = secretProject(t);
  const copy = join(p.ws, "elsewhere", "web");
  initRepo(copy, { ...IGNORE, [PROD]: PROD_TEXT, "src/app.ts": "export const app = 1;\n" });
  assertNoLeak(p.profilePath, ["--mode", "audit", "--repo", `web=${copy}`]);
  assertNoLeak(p.profilePath, ["--repo", `web=${copy}`]);
});

test("secrets.files applies to a sibling checked out with --ref", (t) => {
  const p = secretProject(t);
  const web = join(p.ws, "web");
  initRepo(web, { ...IGNORE, "src/app.ts": "export const app = 1;\n" });
  git(web, "checkout", "-q", "-b", "paired");
  writeTree(web, { [PROD]: PROD_TEXT });
  commitAll(web, "paired change");
  git(web, "checkout", "-q", "main");
  assertNoLeak(p.profilePath, ["--ref", "web=paired"]);
});

test("collect gives the invariants and the checks one shared scan state", async (t) => {
  const { collect, checkContext } = await import(pathToFileURL(RUNNER).href);
  const { openWorkspace } = await import(pathToFileURL(join(PLUGIN, "scripts", "lib", "profile.mjs")).href);
  const p = project(t);
  const ws = openWorkspace(p.profilePath, p.profile);
  const ctx = checkContext(ws);
  // A spy over the scan state: the invariants read file lists through filesOf; the stub check captures ctx.st.
  const read = [];
  const shared = { ...ctx.st, filesOf: (repo) => { read.push(repo.id); return ctx.st.filesOf(repo); } };
  let seen = null;
  const stub = { CHECK: { id: "S1", parts: [{ id: "S1.handlers", tiers: [], diffOnly: false }] },
    run: (c) => { seen = c.st; return []; } };
  const out = collect(ws, p.profile, { ctx: { ...ctx, st: shared }, modules: [stub] });
  assert.equal(seen, shared);
  assert.ok(read.includes("api"));
  assert.equal(out.results.filter((x) => x.id === "invariant.redis-iface" && x.status === "FAIL").length, 1);
});

test("secrets.files applies to a repo's base worktree in diff mode", async (t) => {
  const { collect } = await import(pathToFileURL(RUNNER).href);
  const { openWorkspace } = await import(pathToFileURL(join(PLUGIN, "scripts", "lib", "profile.mjs")).href);
  const { toJson, toSarif } = await import(pathToFileURL(join(PLUGIN, "scripts", "lib", "output.mjs")).href);
  const p = secretProject(t);
  const web = join(p.ws, "web");
  initRepo(web, { ...IGNORE, [PROD]: PROD_TEXT, "src/app.ts": "export const app = 1;\n" });
  // The runner checks each base out as a detached worktree in the temp directory.
  const tree = join(tempDir("wr-base-", t), "web-base");
  git(web, "worktree", "add", "-q", "--detach", tree, "main");
  t.after(() => { try { git(web, "worktree", "remove", "--force", tree); } catch { /* removed with the temp directory */ } });
  const baseWs = openWorkspace(p.profilePath, p.profile, { repoOverrides: { web: tree } });
  const results = collect(baseWs, p.profile).results.filter((x) => x.id !== "secrets.scan");
  assert.deepEqual(results.filter((x) => x.id === "forbidden.no-dyn" && x.file === PROD), []);
  for (const text of [toJson({ mode: "diff", bases: {}, results }), toSarif({ results, profileRel: ".claude/webrig.json" })]) {
    assert.ok(!text.includes(LEAK));
  }
});

test("secrets.files applies when the profile is read from a worktree outside the workspace folder", (t) => {
  const ws = tempDir("wr-sec-", t);
  const app = join(ws, "app");
  const profile = { schemaVersion: 1, workspaceRoot: "..", repos: [{ id: "app", path: ".", tiers: ["spa"] }],
    invariants: [], ci: { format: "json" }, secrets: { files: [`app/${PROD}`] },
    forbidden: [{ id: "no-dyn", rule: "The browser never calls Dynamics.", pattern: "dynamics[.]com", in: ["spa"] }] };
  initRepo(app, { ...IGNORE, ".claude/webrig.json": JSON.stringify(profile, null, 2), [PROD]: PROD_TEXT,
    "src/a.ts": "export const a = 1;\n" });
  // workspaceRoot ".." read from the worktree's own profile copy points at the workspace folder
  // only for app-wt, and the repo's own path "." puts it at the worktree, never at app.
  for (const tree of [join(ws, "app-wt"), join(app, ".claude", "worktrees", "w1"), join(tempDir("wr-sec-far-", t), "deep", "w2")]) {
    git(app, "worktree", "add", "-q", "--detach", tree, "main");
    t.after(() => { try { git(app, "worktree", "remove", "--force", tree); } catch { /* removed with the temp directory */ } });
    assertNoLeak(join(tree, ".claude", "webrig.json"), ["--mode", "audit"]);
  }
});

test("secrets.files applies to a --repo copy when the profile's repo is a worktree of a bare repository", (t) => {
  const ws = tempDir("wr-sec-", t);
  const profile = { schemaVersion: 1, workspaceRoot: "..", repos: [{ id: "app", path: ".", tiers: ["spa"] }],
    invariants: [], ci: { format: "json" }, secrets: { files: [`app/${PROD}`] },
    forbidden: [{ id: "no-dyn", rule: "The browser never calls Dynamics.", pattern: "dynamics[.]com", in: ["spa"] }] };
  const seed = join(tempDir("wr-sec-seed-", t), "seed");
  initRepo(seed, { ...IGNORE, ".claude/webrig.json": JSON.stringify(profile, null, 2), [PROD]: PROD_TEXT,
    "src/a.ts": "export const a = 1;\n" });
  // The main checkout git reports for these worktrees is the folder holding app.git, not app.
  const bare = join(ws, "app.git");
  git(ws, "clone", "-q", "--bare", seed, bare);
  const app = join(ws, "app");
  const app2 = join(ws, "app2");
  git(bare, "worktree", "add", "-q", app, "main");
  git(bare, "worktree", "add", "-q", "--detach", app2, "main");
  t.after(() => { for (const tree of [app2, app]) { try { git(bare, "worktree", "remove", "--force", tree); } catch { /* temp */ } } });
  const profilePath = join(app, ".claude", "webrig.json");
  assertNoLeak(profilePath, ["--mode", "audit", "--repo", `app=${app2}`]);
  assertNoLeak(profilePath, ["--repo", `app=${app2}`]);
});

// ---------------------------------------------------------------- repos and workspaceRoot are governed

test("a head that narrows a tier with tierPaths is profile.changed; the base scope still applies", (t) => {
  const forbidden = [{ id: "no-dyn", rule: "The browser never calls Dynamics.", pattern: "dynamics[.]com", in: ["spa"] }];
  const p = project(t, { invariants: [] });
  writeProfile(p.api, { ...p.profile, repos: [{ id: "api", path: ".", tiers: ["spa"] }], forbidden });
  commitAll(p.api, "spa rule");
  git(p.api, "branch", "-q", "-f", "main");
  writeProfile(p.api, { ...p.profile, repos: [{ id: "api", path: ".", tiers: ["spa"], tierPaths: { spa: "apps/web" } }], forbidden });
  writeTree(p.api, { "src/x.ts": "export const u = \"https://x.dynamics.com\";\n" });
  commitAll(p.api, "narrow the tier and add a call");
  const r = run(p.profilePath);
  assert.equal(r.code, 1, r.stderr);
  const changed = byId(r.out, "profile.changed");
  assert.equal(changed.length, 1, JSON.stringify(r.out.results));
  assert.match(changed[0].reason, /\brepos\b/);
  assert.doesNotMatch(changed[0].reason, /workspaceRoot|forbidden/);
  assert.deepEqual(fails(r.out, "forbidden.no-dyn").map((x) => [x.file, x.new]), [["src/x.ts", true]]);
});

test("the same governed values written with keys in another order are not profile.changed", (t) => {
  const p = project(t);
  const reordered = JSON.parse(JSON.stringify(p.profile));
  reordered.repos = [{ tiers: ["api"], path: ".", id: "api" }];
  reordered.ci = { format: "json" };
  writeTree(p.api, { ".claude/webrig.json": JSON.stringify({ ci: reordered.ci, repos: reordered.repos, forbidden: [],
    invariants: reordered.invariants, schemaVersion: 1 }, null, 2) });
  commitAll(p.api, "reorder");
  const r = run(p.profilePath);
  assert.equal(byId(r.out, "profile.changed").length, 0, JSON.stringify(byId(r.out, "profile.changed")));
});

// ---------------------------------------------------------------- the profile repo is a git top level

test("a profile below the top folder of its git repository exits 2", (t) => {
  const ws = tempDir("wr-run-", t);
  const mono = join(ws, "mono");
  const profile = { schemaVersion: 1, repos: [{ id: "api", path: ".", tiers: ["api"] }], ci: { format: "json" } };
  initRepo(mono, { ...IGNORE, "api/.claude/webrig.json": JSON.stringify(profile), "api/src/a.ts": "export {};\n" });
  for (const mode of ["diff", "audit"]) {
    const r = run(join(mono, "api", ".claude", "webrig.json"), ["--mode", mode]);
    assert.equal(r.code, 2, r.stdout);
    assert.equal(r.stderr.trim(), "The profile must sit in the top folder of its git repository (found it under api/); move .claude/webrig.json to the repository root and run again.");
  }
});

test("a sibling below the top folder of its git repository is profile.stale, and its failures are UNVERIFIED", (t) => {
  const ban = { id: "web-console", source: "D22", kind: "pattern-ban", pattern: "console\\.log\\(", in: ["web:src/**"] };
  const p = project(t, { invariants: [ban],
    repos: [{ id: "api", path: ".", tiers: ["api"] }, { id: "web", path: "../mono/web", tiers: ["spa"] }] });
  initRepo(join(p.ws, "mono"), { ...IGNORE, "web/src/app.ts": "console.log(1);\n" });
  const r = run(p.profilePath);
  assert.notEqual(r.code, 2, r.stderr);
  const stale = byId(r.out, "profile.stale").filter((x) => x.repo === "web");
  assert.equal(stale.length, 1, JSON.stringify(r.out.results));
  assert.equal(stale[0].status, "UNVERIFIED");
  assert.match(stale[0].reason, /top folder of its git repository/);
  assert.equal(r.out.bases.web, undefined);
  assert.deepEqual(byId(r.out, "invariant.web-console").map((x) => [x.status, x.file, x.new]), [["UNVERIFIED", "src/app.ts", true]]);
  assert.equal(byId(r.out, "invariant.web-console")[0].reason,
    "Repo web is below the top folder of its git repository, so its findings are UNVERIFIED; profile the repository root instead.");
});

// ---------------------------------------------------------------- fingerprints follow the matched text

test("editing other text on a line that holds an existing pattern match keeps the match existing", (t) => {
  const p = project(t, { invariants: [CONSOLE_BAN] });
  git(p.api, "checkout", "-q", "main");
  writeTree(p.api, { "src/log.ts": "const a = \"x\"; console.log(a);\n" });
  commitAll(p.api, "existing log");
  git(p.api, "checkout", "-q", "-B", "feature");
  writeTree(p.api, { "src/log.ts": "const total = 'x'; console.log(total);\n" });
  commitAll(p.api, "rename a variable, change quotes");
  const r = run(p.profilePath);
  const f = fails(r.out, "invariant.no-console");
  assert.deepEqual(f.map((x) => [x.file, x.new, x.evidence]), [["src/log.ts", false, "const total = 'x'; console.log(total);"]]);
  assert.equal(r.code, 0, JSON.stringify(r.out.results.filter((x) => x.new)));
});

// ---------------------------------------------------------------- a sibling without a base

test("a shallow sibling reports its failures UNVERIFIED, naming the missing base; exit 0", (t) => {
  const ban = { id: "web-console", source: "D22", kind: "pattern-ban", pattern: "console\\.log\\(", in: ["web:src/**"] };
  const p = project(t, { invariants: [ban],
    repos: [{ id: "api", path: ".", tiers: ["api"] }, { id: "web", path: "../web", tiers: ["spa"] }] });
  const origin = join(p.ws, "web-origin");
  initRepo(origin, { ...IGNORE, "src/app.ts": "console.log(1);\n" });
  commitAll(origin, "second");
  git(p.ws, "clone", "-q", "--depth", "1", pathToFileURL(origin).href, join(p.ws, "web"));
  const r = run(p.profilePath);
  assert.equal(r.code, 0, JSON.stringify(r.out?.results));
  const nb = byId(r.out, "runner.no-base");
  assert.deepEqual(nb.map((x) => [x.repo, x.status]), [["web", "UNVERIFIED"]]);
  const f = byId(r.out, "invariant.web-console");
  assert.deepEqual(f.map((x) => [x.status, x.file, x.line]), [["UNVERIFIED", "src/app.ts", 1]]);
  assert.match(f[0].reason, /^Repo web is a shallow clone, so this finding is not judged against a base; fetch its full history and run again \(the finding: This text matches/);
  assert.equal(r.out.bases.web, undefined);
});

test("a sibling whose base cannot be checked out reports its failures UNVERIFIED and says what to do", (t) => {
  const ban = { id: "web-console", source: "D22", kind: "pattern-ban", pattern: "console\\.log\\(", in: ["web:src/**"] };
  const p = project(t, { invariants: [ban],
    repos: [{ id: "api", path: ".", tiers: ["api"] }, { id: "web", path: "../web", tiers: ["spa"] }] });
  const web = join(p.ws, "web");
  initRepo(web, { ...IGNORE, "src/app.ts": "console.log(1);\n" });
  // git cannot record a new worktree when .git/worktrees is a file.
  writeFileSync(join(web, ".git", "worktrees"), "");
  const r = run(p.profilePath);
  assert.equal(r.code, 0, JSON.stringify(r.out?.results));
  const f = byId(r.out, "invariant.web-console");
  assert.deepEqual(f.map((x) => [x.status, x.file, x.reason]), [["UNVERIFIED", "src/app.ts",
    "Repo web could not be checked out at its base, so its findings are UNVERIFIED; run git worktree prune and run again."]]);
});

test("S1: a sibling at its default tip with no --ref makes a route with no handler UNVERIFIED (sibling not paired); --ref makes it FAIL", (t) => {
  const ws = tempDir("wr-run-", t);
  const web = join(ws, "web");
  const api = join(ws, "api");
  const table = (...paths) => `export const routes = [\n${paths.map((p) => `  { method: "GET", path: "${p}" },`).join("\n")}\n];\n`;
  const profile = { schemaVersion: 1, shape: "spa-api",
    repos: [{ id: "web", path: ".", tiers: ["spa", "contract"] }, { id: "api", path: "../api", tiers: ["api"] }],
    contract: { path: "web:src/contract.ts", style: "route-table", routesExport: "routes", handlersPath: ["api:src/routes/**"], basePath: "/api" },
    invariants: [], forbidden: [], ci: { format: "json" } };
  initRepo(web, { ...IGNORE, ".claude/webrig.json": JSON.stringify(profile, null, 2), "src/contract.ts": table("/orders/{id}") });
  initRepo(api, { ...IGNORE,
    "src/server.ts": 'import express from "express";\nimport orders from "./routes/orders";\nconst app = express();\napp.use("/api", orders);\n',
    "src/routes/orders.ts": 'import { Router } from "express";\nconst r = Router();\nr.get("/orders/:id", h);\nexport default r;\n' });
  git(api, "checkout", "-q", "-b", "paired");
  writeTree(api, { "src/routes/notes.ts": "export const note = 1;\n" });
  commitAll(api, "paired change");
  git(api, "checkout", "-q", "main");
  git(web, "checkout", "-q", "-b", "feature");
  writeTree(web, { "src/contract.ts": table("/orders/{id}", "/invoices") });
  commitAll(web, "a route whose handler is in the paired api branch");
  const profilePath = join(web, ".claude", "webrig.json");

  const unpaired = run(profilePath);
  assert.equal(unpaired.code, 0, unpaired.stderr);
  const s1 = byId(unpaired.out, "S1.handlers");
  assert.deepEqual(s1.map((x) => [x.status, x.repo, x.file, x.line, x.new]), [["UNVERIFIED", "web", "src/contract.ts", 3, true]]);
  assert.match(s1[0].reason, /^UNVERIFIED \(sibling not paired\): .*--ref api=<branch>/);

  const paired = run(profilePath, ["--ref", "api=paired"]);
  assert.equal(paired.code, 1, paired.stderr);
  assert.deepEqual(byId(paired.out, "S1.handlers").map((x) => [x.status, x.file, x.line, x.new, x.reason]),
    [["FAIL", "src/contract.ts", 3, true, "Route GET /invoices in the contract has no handler; add the handler or remove the route."]]);

  const audit = run(profilePath, ["--mode", "audit"]);
  assert.deepEqual(byId(audit.out, "S1.handlers").map((x) => x.status), ["UNVERIFIED"]);
});

test("S1: a sibling api repo that is not checked out makes a route with no handler UNVERIFIED (sibling not paired)", (t) => {
  const web = join(tempDir("wr-run-", t), "web");
  const profile = { schemaVersion: 1, shape: "spa-api",
    repos: [{ id: "web", path: ".", tiers: ["spa", "contract"] }, { id: "api", path: "../api", tiers: ["api"] }],
    contract: { path: "web:src/contract.ts", style: "route-table", routesExport: "routes", handlersPath: ["api:src/routes/**"], basePath: "/api" },
    invariants: [], forbidden: [], ci: { format: "json" } };
  initRepo(web, { ...IGNORE, ".claude/webrig.json": JSON.stringify(profile, null, 2),
    "src/contract.ts": 'export const routes = [\n  { method: "GET", path: "/orders/{id}" },\n];\n' });
  git(web, "checkout", "-q", "-b", "feature");
  const r = run(join(web, ".claude", "webrig.json"), ["--mode", "audit"]);
  assert.equal(r.code, 0, r.stderr);
  const s1 = byId(r.out, "S1.handlers");
  assert.deepEqual(s1.map((x) => [x.status, x.repo, x.file, x.line]), [["UNVERIFIED", "web", "src/contract.ts", 2]]);
  assert.match(s1[0].reason, /^UNVERIFIED \(sibling not paired\): .*repo api is not checked out; check it out or pass --ref api=<branch>/);
});

/** One repo "api" holding the contract and api tiers: GET /a and GET /b and a legacy file on main, then a feature branch. */
function contractProject(t) {
  const api = join(tempDir("wr-run-", t), "api");
  const table = (...paths) => `export const routes = [\n${paths.map((p) => `  { method: "GET", path: "${p}" },`).join("\n")}\n];\n`;
  const profile = { schemaVersion: 1, shape: "spa-api", repos: [{ id: "api", path: ".", tiers: ["contract", "api"] }],
    contract: { path: "api:src/contract.ts", style: "route-table", routesExport: "routes" },
    legacy: [{ id: "fabrikam-v1", paths: ["api:src/legacy/**"], status: "migrating" }],
    invariants: [], forbidden: [], ci: { format: "json" } };
  initRepo(api, { ...IGNORE, ".claude/webrig.json": JSON.stringify(profile, null, 2), "src/contract.ts": table("/a", "/b"),
    "src/legacy/x.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n" });
  git(api, "checkout", "-q", "-b", "feature");
  return { api, table, profilePath: join(api, ".claude", "webrig.json") };
}

test("S1 diff parts: a renamed route and a legacy edit are new UNVERIFIED (needs spec) in diff mode; audit has none of them", (t) => {
  const p = contractProject(t);
  writeTree(p.api, { "src/contract.ts": p.table("/a", "/b2"), "src/legacy/x.ts": "export const a = 1;\nexport const b = 22;\nexport const c = 3;\n" });
  commitAll(p.api, "rename a route and edit a legacy file");
  const diff = run(p.profilePath);
  assert.equal(diff.code, 0, diff.stderr);
  const parts = (out) => out.results.filter((x) => ["S1.legacy", "S1.breaking", "S1.expand-contract"].includes(x.id));
  assert.deepEqual(parts(diff.out).map((x) => [x.id, x.status, x.file, x.line, x.evidence, x.new]), [
    ["S1.legacy", "UNVERIFIED", "src/legacy/x.ts", 2, "export const b = 22;", true],
    ["S1.breaking", "UNVERIFIED", "src/contract.ts", null, "GET /b", true],
    ["S1.expand-contract", "UNVERIFIED", "src/contract.ts", null, "GET /b", true],
  ]);
  for (const x of parts(diff.out)) assert.match(x.reason, /^UNVERIFIED \(needs spec\): /);
  const audit = run(p.profilePath, ["--mode", "audit"]);
  assert.equal(audit.code, 0, audit.stderr);
  assert.deepEqual(parts(audit.out), []);
});

test("diff mode: each tree's scan state is the same object for its run and for runDiff", async (t) => {
  const { main } = await import(pathToFileURL(RUNNER).href);
  const { MODULES } = await import(pathToFileURL(join(PLUGIN, "scripts", "checks", "index.mjs")).href);
  const p = contractProject(t);
  writeTree(p.api, { "src/contract.ts": p.table("/a") });
  commitAll(p.api, "remove a route");
  const runs = [];
  let diffSeen = null;
  const stub = { CHECK: { id: "S3", parts: [{ id: "S3.render", tiers: [], diffOnly: false }, { id: "S3.message-text", tiers: [], diffOnly: true }] },
    run: (c) => { runs.push(c.st); return []; },
    runDiff: (head, base) => { diffSeen = { head: head.st, base: base.st }; return []; } };
  MODULES.push(stub);
  t.after(() => MODULES.splice(MODULES.indexOf(stub), 1));
  const code = await main(["--profile", p.profilePath, "--out", join(tempDir("wr-out-", t), "r.json")]);
  assert.equal(code, 0);
  assert.equal(runs.length, 2);
  assert.notEqual(runs[0], runs[1]);
  assert.equal(runs[0].repos[0].root, p.api);
  assert.equal(diffSeen.head, runs[0]);
  assert.equal(diffSeen.base, runs[1]);
});

test("S1 diff parts with the contract tier unheld: one existing UNVERIFIED (tier missing) each in diff mode, none in audit", (t) => {
  const api = join(tempDir("wr-run-", t), "api");
  const profile = { schemaVersion: 1, shape: "spa-api", repos: [{ id: "api", path: ".", tiers: ["api"] }],
    invariants: [], forbidden: [], ci: { format: "json" } };
  initRepo(api, { ...IGNORE, ".claude/webrig.json": JSON.stringify(profile, null, 2), "src/a.ts": "export const a = 1;\n" });
  git(api, "checkout", "-q", "-b", "feature");
  writeTree(api, { "src/b.ts": "export const b = 2;\n" });
  commitAll(api, "unrelated");
  const profilePath = join(api, ".claude", "webrig.json");
  const parts = ["S1.legacy", "S1.breaking", "S1.expand-contract"];
  const diff = run(profilePath);
  assert.equal(diff.code, 0, diff.stderr);
  assert.deepEqual(parts.map((id) => byId(diff.out, id).map((x) => [x.status, x.new, x.file])), parts.map(() => [["UNVERIFIED", false, null]]));
  for (const id of parts) assert.match(byId(diff.out, id)[0].reason, /^UNVERIFIED \(tier missing\): /);
  assert.equal(diff.out.skipped.some((x) => parts.includes(x.id)), false);
  const audit = run(profilePath, ["--mode", "audit"]);
  assert.equal(audit.code, 0, audit.stderr);
  assert.deepEqual(parts.flatMap((id) => byId(audit.out, id)), []);
  assert.deepEqual(byId(audit.out, "S1.handlers").map((x) => x.status), ["UNVERIFIED"]);
});

// ---------------------------------------------------------------- the platform and spa-api fixtures end to end

const platformProfile = (root) => join(root, "contoso-api", ".claude", "webrig.json");
// secrets.scan depends on whether gitleaks is installed, so the multisets leave it out.
const idStatus = (out) => out.results.filter((x) => x.id !== "secrets.scan").map((x) => `${x.id} ${x.status}`).sort();
const located = (results) => results.filter((x) => /^S\d\./.test(x.id) && x.status !== "PASS")
  .map((x) => [x.id, x.status, x.repo, x.file, x.line]);
const FIXED_IDS = ["secrets.scan", "profile.missing-key", "profile.stale", "profile.changed", "runner.no-base", "runner.no-typescript"];

// Hand-listed from the platform fixture: contoso-api is the profile's repo, and contoso-web holds the contract.
const PLATFORM_AUDIT = [
  // No repo has TypeScript installed.
  "runner.no-typescript UNVERIFIED",
  // POST /orders has no handler; the DELETE handler has no route, and web is at its default branch tip.
  "S1.handlers FAIL", "S1.handlers UNVERIFIED",
  // The error map compares err.message with a string.
  "S3.message-text FAIL",
  // INVOICE_LOCKED is not rendered; the 404 body has no correlation id.
  "S3.render FAIL", "S3.render UNVERIFIED",
  // An access token is written to sessionStorage.
  "S4.spa UNVERIFIED",
  // The invoices cache key leaves out companyId.
  "S4.isolation FAIL",
  // Tenant binding reads claims.email.
  "S4.binding UNVERIFIED",
  // The cleanup job imports redis outside src/shared-state.
  "S5.interface FAIL",
  // The contract test script exits 0.
  "S5.contract-tests PASS",
].sort();

const PLATFORM_LOCATED = [
  ["S1.handlers", "FAIL", "web", "src/contract/routes.ts", 12],
  ["S1.handlers", "UNVERIFIED", "api", "src/routes/customers.ts", 17],
  ["S3.message-text", "FAIL", "api", "src/errors/map.ts", 6],
  ["S3.render", "FAIL", "web", "src/contract/errors.ts", 4],
  ["S3.render", "UNVERIFIED", "api", "src/errors/map.ts", 7],
  ["S4.spa", "UNVERIFIED", "web", "src/auth/session.ts", 3],
  ["S4.isolation", "FAIL", "api", "src/routes/customers.ts", 14],
  ["S4.binding", "UNVERIFIED", "api", "src/auth/scope.ts", 11],
  ["S5.interface", "FAIL", "api", "src/jobs/cleanup.ts", 1],
];

test("platform audit: the hand-listed id/status multiset, each part at its fixture line; exit 1", (t) => {
  const root = materialise("platform", t);
  const r = run(platformProfile(root), ["--mode", "audit", "--format", "json"]);
  assert.equal(r.code, 1, r.stderr);
  assert.deepEqual(idStatus(r.out), PLATFORM_AUDIT);
  assert.deepEqual(located(r.out.results), PLATFORM_LOCATED);
  assert.deepEqual(r.out.skipped, []);
  assert.equal(r.out.results.filter((x) => x.id === "secrets.scan" && x.status === "FAIL").length, 0);
  const reason = (id, status) => r.out.results.find((x) => x.id === id && x.status === status).reason;
  assert.equal(reason("S1.handlers", "FAIL"), "Route POST /orders in the contract has no handler; add the handler or remove the route.");
  assert.match(reason("S1.handlers", "UNVERIFIED"),
    /^UNVERIFIED \(sibling not paired\): handler DELETE \/customers\/:param has no route in the contract, .*--ref web=<branch>/);
  assert.equal(reason("S3.render", "FAIL"), "Error code INVOICE_LOCKED is not rendered by the SPA; add it to web:src/errors/** or map it to a rendered code.");
  assert.equal(reason("S4.isolation", "FAIL"), "Cache key does not include company; build it from the isolation identifiers.");
  for (const id of ["S3.render", "S4.spa", "S4.binding"]) assert.match(reason(id, "UNVERIFIED"), /^UNVERIFIED \(candidate\): /);
});

test("platform audit as SARIF: every ruleId is a part id or a fixed id", (t) => {
  const root = materialise("platform", t);
  const r = runNode(RUNNER, ["--profile", platformProfile(root), "--mode", "audit", "--format", "sarif"]);
  assert.equal(r.code, 1, r.stderr);
  const ids = JSON.parse(r.stdout).runs[0].results.map((x) => x.ruleId);
  for (const id of ids) assert.ok(PART_IDS.includes(id) || FIXED_IDS.includes(id), id);
  for (const part of ["S1.handlers", "S3.render", "S4.isolation", "S5.interface"]) assert.ok(ids.includes(part), part);
});

test("platform diff: a contract route added without a handler is the one new FAIL, in S1.handlers; exit 1", (t) => {
  const root = materialise("platform", t);
  const web = join(root, "contoso-web");
  git(web, "checkout", "-q", "-b", "feature");
  appendFileSync(join(web, "src", "contract", "routes.ts"), "export const cancelOrder = defineRoute({ method: \"DELETE\", path: \"/orders/:id\" });\n");
  commitAll(web, "add a route without a handler");
  const r = run(platformProfile(root), ["--format", "json"]);
  assert.equal(r.code, 1, r.stderr);
  assert.equal(r.out.mode, "diff");
  assert.deepEqual(r.out.results.filter((x) => x.status === "FAIL" && x.new).map((x) => [x.id, x.repo, x.file, x.line, x.reason]),
    [["S1.handlers", "web", "src/contract/routes.ts", 13, "Route DELETE /orders/:param in the contract has no handler; add the handler or remove the route."]]);
});

test("platform --checks S2 gives the v0.3 placeholders and no S2 result", (t) => {
  const root = materialise("platform", t);
  const r = run(platformProfile(root), ["--mode", "audit", "--checks", "S2", "--format", "json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out.skipped, PART_IDS.filter((id) => id.startsWith("S2.")).map((id) => ({ id, reason: "S2 arrives in WEBRIG v0.3." })));
  assert.deepEqual(r.out.results.filter((x) => /^S\d\./.test(x.id)), []);
});

/** A typescript package directory: from the repository root, or WEBRIG_TEST_TYPESCRIPT_DIR. */
function typescriptDir() {
  if (process.env.WEBRIG_TEST_TYPESCRIPT_DIR) return process.env.WEBRIG_TEST_TYPESCRIPT_DIR;
  try {
    return join(createRequire(join(process.cwd(), "package.json")).resolve("typescript/package.json"), "..");
  } catch {
    return null;
  }
}

test("platform: with TypeScript in api and web, the check results are the same", { skip: typescriptDir() ? false : "typescript is not installed" }, async (t) => {
  const { checkContext, pairedRepos } = await import(pathToFileURL(RUNNER).href);
  const { openWorkspace, loadProfile } = await import(pathToFileURL(join(PLUGIN, "scripts", "lib", "profile.mjs")).href);
  const { runChecks } = await import(pathToFileURL(join(PLUGIN, "scripts", "checks", "index.mjs")).href);
  const root = materialise("platform", t);
  const ws = openWorkspace(platformProfile(root), loadProfile(platformProfile(root)).profile);
  const repos = ["contoso-api", "contoso-web"].map((d) => join(root, d));
  for (const repo of repos) appendFileSync(join(repo, ".git", "info", "exclude"), "node_modules/\n");
  const checks = () => {
    const ctx = checkContext(ws, pairedRepos(ws, "api", {}));
    return { ctx, results: runChecks(ctx, { audit: true }).results };
  };
  const plain = checks();
  for (const repo of repos) {
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    symlinkSync(typescriptDir(), join(repo, "node_modules", "typescript"), "junction");
  }
  const typed = checks();
  for (const id of ["api", "web"]) assert.ok(typed.ctx.st.tsFor(typed.ctx.st.repos.find((x) => x.id === id)), `typescript loads in ${id}`);
  assert.deepEqual(typed.results, plain.results);
  assert.deepEqual(located(typed.results), PLATFORM_LOCATED);
});

test("platform: each file is parsed once per scan state across S1, S3, S4 and S5, with the same results", async (t) => {
  const { checkContext, pairedRepos } = await import(pathToFileURL(RUNNER).href);
  const { openWorkspace, loadProfile } = await import(pathToFileURL(join(PLUGIN, "scripts", "lib", "profile.mjs")).href);
  const { runChecks } = await import(pathToFileURL(join(PLUGIN, "scripts", "checks", "index.mjs")).href);
  const { scanState } = await import(pathToFileURL(join(PLUGIN, "scripts", "lib", "scan-state.mjs")).href);
  const { shapesOf } = await import(pathToFileURL(join(PLUGIN, "scripts", "lib", "js-shapes.mjs")).href);
  const root = materialise("platform", t);
  const ws = openWorkspace(platformProfile(root), loadProfile(platformProfile(root)).profile);
  const plain = checkContext(ws, pairedRepos(ws, "api", {}));
  const parses = new Map();
  const parse = (text, ts, file) => { parses.set(file, (parses.get(file) ?? 0) + 1); return shapesOf(text, ts); };
  const counted = { ...plain, st: scanState(plain.ws, { parse }) };
  const results = runChecks(counted, { audit: true }).results;
  assert.ok(parses.size > 5, `${parses.size} files parsed`);
  assert.deepEqual([...parses].filter(([, n]) => n !== 1), []);
  assert.deepEqual(results, runChecks(plain, { audit: true }).results);
});

test("spa-api audit: S5 is skipped for the shape, and every other built part passes; exit 0", (t) => {
  const root = materialise("spa-api", t);
  const profilePath = join(root, ".claude", "webrig.json");
  const r = run(profilePath, ["--mode", "audit", "--format", "json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.out.skipped, ["S5.interface", "S5.contract-tests"].map((id) => ({ id, reason: "S5 does not apply to the spa-api shape." })));
  assert.deepEqual(idStatus(r.out), [
    "runner.no-typescript UNVERIFIED",
    "S1.handlers PASS", "S3.message-text PASS", "S3.render PASS",
    "S4.spa PASS", "S4.isolation PASS", "S4.binding PASS",
  ].sort());
  // The ADR folder is the decisions register; ADR-0001 is also an architecture source, as detect proposes.
  const reg = runNode(join(PLUGIN, "scripts", "registers.mjs"), ["--profile", profilePath]);
  assert.equal(reg.code, 0, reg.stderr);
  assert.deepEqual(JSON.parse(reg.stdout).registers.decisions.map((e) => [e.id, e.status, e.source]), [
    ["ADR-0001", "accepted", "app:docs/adr/0001-record-architecture.md"],
    ["ADR-0002", "accepted", "app:docs/adr/0002-keep-tokens-in-the-msal-cache.md"],
  ]);
});
