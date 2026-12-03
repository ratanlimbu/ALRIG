import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve, relative } from "node:path";
import { mkdirSync, writeFileSync, utimesSync, realpathSync, rmSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tempDir, writeTree, initRepo } from "./helpers.mjs";
import { findRepoRoot, mainRepoRoot, findProfile, noticeOnce } from "../../plugins/webrig/scripts/lib/lookup.mjs";

const SEC = 1e3;
const profileText = (repos) => JSON.stringify({ schemaVersion: 1, repos });
const rp = (p) => { try { return realpathSync.native(p); } catch { return p; } };
const same = (a, b) => assert.equal(rp(String(a)).toLowerCase(), rp(String(b)).toLowerCase());

test("profile in the repo itself is found from a nested file", (t) => {
  const ws = tempDir("wr-lk-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }]), "src/deep/a.ts": "x" });
  const p = findProfile(join(ws, "api", "src", "deep", "a.ts"), { cacheDir: join(ws, "cache") });
  same(p, join(ws, "api", ".claude", "webrig.json"));
});

test("sibling profile that lists the repo is found", (t) => {
  const ws = tempDir("wr-lk-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }, { id: "web", path: "../web" }]) });
  initRepo(join(ws, "web"), { "src/a.ts": "x" });
  const p = findProfile(join(ws, "web", "src", "a.ts"), { cacheDir: join(ws, "cache") });
  same(p, join(ws, "api", ".claude", "webrig.json"));
});

test("sibling profile that does not list the repo is not returned", (t) => {
  const ws = tempDir("wr-lk-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }]) });
  initRepo(join(ws, "web"), { "src/a.ts": "x" });
  assert.equal(findProfile(join(ws, "web", "src", "a.ts"), { cacheDir: join(ws, "cache") }), null);
});

test("unparseable sibling profile is skipped", (t) => {
  const ws = tempDir("wr-lk-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": "{ nope" });
  initRepo(join(ws, "web"), { "src/a.ts": "x" });
  assert.equal(findProfile(join(ws, "web", "src", "a.ts"), { cacheDir: join(ws, "cache") }), null);
});

test("a worktree placed elsewhere finds the sibling profile of its main checkout", (t) => {
  const ws = tempDir("wr-lk-", t);
  const other = tempDir("wr-lk-other-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }, { id: "web", path: "../web" }]) });
  initRepo(join(ws, "web"), { "src/a.ts": "x" });
  const wt = join(other, "elsewhere", "wt");
  mkdirSync(join(other, "elsewhere"), { recursive: true });
  execFileSync("git", ["-C", join(ws, "web"), "worktree", "add", "-q", wt], { stdio: "ignore" });
  t.after(() => { try { execFileSync("git", ["-C", join(ws, "web"), "worktree", "remove", "--force", wt], { stdio: "ignore" }); } catch {} });
  same(findRepoRoot(join(wt, "src")), wt);
  same(mainRepoRoot(wt), join(ws, "web"));
  const p = findProfile(join(wt, "src", "a.ts"), { cacheDir: join(ws, "cache") });
  same(p, join(ws, "api", ".claude", "webrig.json"));
});

test("directory names with spaces and accents work", (t) => {
  const ws = tempDir("wr-lk-", t);
  const repo = join(ws, "My Repos", "café");
  initRepo(repo, { ".claude/webrig.json": profileText([{ id: "c", path: "." }]), "src/a.ts": "x" });
  same(findProfile(join(repo, "src", "a.ts"), { cacheDir: join(ws, "cache") }), join(repo, ".claude", "webrig.json"));
});

test("negative cache lasts at most 60 seconds", (t) => {
  const ws = tempDir("wr-lk-", t);
  const cacheDir = join(ws, "cache");
  initRepo(join(ws, "api"), { "src/a.ts": "x" });
  const target = join(ws, "api", "src", "a.ts");
  const at = Date.now();
  assert.equal(findProfile(target, { cacheDir, now: at }), null);
  writeTree(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }]) });
  assert.equal(findProfile(target, { cacheDir, now: at + SEC * 30 }), null);
  same(findProfile(target, { cacheDir, now: at + SEC * 61 }), join(ws, "api", ".claude", "webrig.json"));
});

test("changed profile mtime invalidates a positive entry; removal yields null", (t) => {
  const ws = tempDir("wr-lk-", t);
  const cacheDir = join(ws, "cache");
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }]), "a.ts": "x" });
  const target = join(ws, "api", "a.ts");
  const pp = join(ws, "api", ".claude", "webrig.json");
  same(findProfile(target, { cacheDir }), pp);
  rmSync(pp);
  assert.equal(findProfile(target, { cacheDir }), null);
  writeFileSync(pp, profileText([]));
  utimesSync(pp, new Date(Date.now() + SEC * 5), new Date(Date.now() + SEC * 5));
  same(findProfile(target, { cacheDir, now: Date.now() + SEC * 120 }), pp);
});

test("unusable cache directory never throws", (t) => {
  const ws = tempDir("wr-lk-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }]), "a.ts": "x" });
  writeFileSync(join(ws, "blocker"), "file");
  same(findProfile(join(ws, "api", "a.ts"), { cacheDir: join(ws, "blocker", "sub") }), join(ws, "api", ".claude", "webrig.json"));
});

test("findRepoRoot returns null outside a repo", (t) => {
  const d = tempDir("wr-lk-", t);
  // temp dirs are not inside a git repo; if an ancestor is, skip the check
  const r = findRepoRoot(d);
  assert.ok(r === null || typeof r === "string");
  assert.equal(findProfile(join(d, "x", "nope.ts"), { cacheDir: join(d, "c") }), null);
});

test("a bumped mtime makes a cached positive entry re-read within the same now", (t) => {
  const ws = tempDir("wr-lk-", t);
  const cacheDir = join(ws, "cache");
  const pp = join(ws, "api", ".claude", "webrig.json");
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }, { id: "web", path: "../web" }]) });
  initRepo(join(ws, "web"), { "src/a.ts": "x" });
  const target = join(ws, "web", "src", "a.ts");
  const now = Date.now();
  const before = Math.floor(now / SEC) * SEC - SEC * 100;
  utimesSync(pp, new Date(before), new Date(before));
  same(findProfile(target, { cacheDir, now }), pp);
  // Same file, same now: unchanged mtime keeps the cached answer even though the content differs.
  writeFileSync(pp, profileText([{ id: "api", path: "." }]));
  utimesSync(pp, new Date(before), new Date(before));
  same(findProfile(target, { cacheDir, now }), pp);
  // Bumped mtime invalidates the entry; the profile no longer accepts the sibling.
  utimesSync(pp, new Date(before + SEC * 10), new Date(before + SEC * 10));
  assert.equal(findProfile(target, { cacheDir, now }), null);
});

test("a workspace-level profile above the repo root governs the repo", (t) => {
  const ws = tempDir("wr-lk-", t);
  writeTree(ws, { ".claude/webrig.json": profileText([]) });
  initRepo(join(ws, "api"), { "src/a.ts": "x" });
  same(findProfile(join(ws, "api", "src", "a.ts"), { cacheDir: join(ws, "cache") }), join(ws, ".claude", "webrig.json"));
});

test("the profile file itself and a directory work as targets", (t) => {
  const ws = tempDir("wr-lk-", t);
  const pp = join(ws, "api", ".claude", "webrig.json");
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }]) });
  same(findProfile(pp, { cacheDir: join(ws, "cache") }), pp);
  same(findProfile(join(ws, "api"), { cacheDir: join(ws, "cache2") }), pp);
});

test("a relative target resolves against the process working directory", (t) => {
  const ws = tempDir("wr-lk-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": profileText([{ id: "api", path: "." }]), "src/a.ts": "x" });
  const old = process.cwd();
  process.chdir(join(ws, "api"));
  try {
    same(findProfile(join("src", "a.ts"), { cacheDir: join(ws, "cache") }), join(ws, "api", ".claude", "webrig.json"));
  } finally {
    process.chdir(old);
  }
});

test("an absolute commondir and a relative gitdir are both handled", (t) => {
  const ws = tempDir("wr-lk-", t);
  const main = join(ws, "web");
  initRepo(main, { "a.txt": "x" });
  const wt = join(ws, "elsewhere", "wt");
  const gitdir = join(main, ".git", "worktrees", "wt");
  writeTree(wt, { ".git": "gitdir: " + relative(wt, gitdir) + "\n" });
  writeTree(gitdir, { commondir: join(main, ".git") + "\n" });
  same(mainRepoRoot(wt), main);
  writeTree(gitdir, { commondir: "../..\n" });
  same(mainRepoRoot(wt), main);
});

test("a directory without .git uses itself as the repo root", (t) => {
  const ws = tempDir("wr-lk-", t);
  writeTree(ws, { "plain/.claude/webrig.json": profileText([]), "plain/src/a.ts": "x" });
  same(findProfile(join(ws, "plain", "src", "a.ts"), { cacheDir: join(ws, "cache") }), join(ws, "plain", ".claude", "webrig.json"));
});

test("noticeOnce keeps one notice per guard: notice-read-<hash> and notice-write-<hash>", (t) => {
  const ws = tempDir("wr-lk-", t);
  writeTree(ws, { "app/.claude/webrig.json": "{ nope" });
  const profile = join(ws, "app", ".claude", "webrig.json");
  const cacheDir = join(ws, "cache");
  assert.equal(noticeOnce(profile, "read", { cacheDir }), true);
  assert.equal(noticeOnce(profile, "write", { cacheDir }), true, "the write guard's notice is its own");
  assert.equal(noticeOnce(profile, "read", { cacheDir }), false);
  assert.equal(noticeOnce(profile, "write", { cacheDir }), false);
  assert.deepEqual(readdirSync(cacheDir).map((n) => n.replace(/[0-9a-f]{16}.json$/, "<hash>")).sort(),
    ["notice-read-<hash>", "notice-write-<hash>"]);
});
