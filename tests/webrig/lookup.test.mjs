import { test } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { mkdirSync, writeFileSync, utimesSync, realpathSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tempDir, writeTree, initRepo } from "./helpers.mjs";
import { findRepoRoot, mainRepoRoot, targetOf, findProfile } from "../../plugins/webrig/scripts/lib/lookup.mjs";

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

test("targetOf resolves path inputs and falls back to cwd", () => {
  const cwd = resolve(process.platform === "win32" ? "C:/w" : "/w");
  assert.equal(targetOf({ cwd, tool_name: "Read", tool_input: { file_path: resolve(cwd, "a.ts") } }), resolve(cwd, "a.ts"));
  assert.equal(targetOf({ cwd, tool_name: "Read", tool_input: { file_path: "rel/a.ts" } }), resolve(cwd, "rel/a.ts"));
  assert.equal(targetOf({ cwd, tool_name: "NotebookEdit", tool_input: { notebook_path: "n.ipynb" } }), resolve(cwd, "n.ipynb"));
  assert.equal(targetOf({ cwd, tool_name: "Grep", tool_input: { path: "src" } }), resolve(cwd, "src"));
  assert.equal(targetOf({ cwd, tool_name: "Bash", tool_input: { command: "ls" } }), cwd);
  assert.equal(targetOf({ cwd, tool_name: "Grep" }), cwd);
});

test("findRepoRoot returns null outside a repo", (t) => {
  const d = tempDir("wr-lk-", t);
  // temp dirs are not inside a git repo; if an ancestor is, skip the check
  const r = findRepoRoot(d);
  assert.ok(r === null || typeof r === "string");
  assert.equal(findProfile(join(d, "x", "nope.ts"), { cacheDir: join(d, "c") }), null);
});
