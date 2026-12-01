import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, renameSync } from "node:fs";
import { classify, classifyAudit } from "../../plugins/webrig/scripts/lib/classify.mjs";
import { assignFingerprints } from "../../plugins/webrig/scripts/lib/fingerprint.mjs";
import {
  git, isGitRepo, isShallow, defaultBranch, mergeBase, revParse, addWorktree, removeWorktree,
  renamesSince, changedLines, secretExcludePathspecs,
} from "../../plugins/webrig/scripts/lib/git.mjs";
import { tempDir, initRepo, writeTree } from "./helpers.mjs";

const r = (over) => ({ id: "S4.isolation", status: "FAIL", reason: "x", repo: "api", file: "src/a.ts", line: 1, evidence: "bad()", ...over });
const ctx = (over = {}) => ({ renames: new Map(), changed: new Map(), acceptedFingerprints: new Set(), ...over });

test("existing finding is not new; a different one is new", () => {
  const out = classify([r({}), r({ evidence: "worse()", line: 5 })], [r({})], ctx({ changed: new Map([["api", new Map([["src/a.ts", new Set([5])]])]]) }));
  assert.deepEqual(out.map((x) => x.new), [false, true]);
});

test("renamed file keeps findings existing", () => {
  const out = classify([r({ file: "src/new.ts" })], [r({ file: "src/old.ts" })],
    ctx({ renames: new Map([["api", new Map([["src/old.ts", "src/new.ts"]])]]) }));
  assert.equal(out[0].new, false);
});

test("changed fingerprint on unchanged line is existing; on changed line is new", () => {
  const head = [r({ evidence: "bad(1)", line: 3 })];
  const base = [r({ evidence: "bad(2)", line: 3 })];
  assert.equal(classify(head, base, ctx())[0].new, false);
  const changed = new Map([["api", new Map([["src/a.ts", new Set([3])]])]]);
  assert.equal(classify(head, base, ctx({ changed }))[0].new, true);
  const all = new Map([["api", new Map([["src/a.ts", null]])]]);
  assert.equal(classify(head, base, ctx({ changed: all }))[0].new, true);
});

test("second identical finding is new", () => {
  const changed = new Map([["api", new Map([["src/a.ts", new Set([9])]])]]);
  const out = classify([r({ line: 1 }), r({ line: 9 })], [r({ line: 1 })], ctx({ changed }));
  assert.deepEqual(out.map((x) => x.new), [false, true]);
});

test("UNVERIFIED in both is existing", () => {
  const u = r({ status: "UNVERIFIED", file: null, line: null, evidence: null });
  assert.equal(classify([u], [u], ctx())[0].new, false);
});

test("location-less FAIL in both is existing; with different status is new", () => {
  const f = r({ id: "invariant.x", file: null, line: null, evidence: null, repo: null });
  assert.equal(classify([f], [{ ...f, evidence: "z" }], ctx())[0].new, false);
  assert.equal(classify([f], [{ ...f, status: "PASS" }], ctx())[0].new, true);
});

test("accepted fingerprints are marked; inputs are not mutated", () => {
  const head = [r({})];
  const fp = assignFingerprints(head)[0].fingerprint;
  const out = classify(head, [], ctx({ acceptedFingerprints: new Set([fp]) }));
  assert.equal(out[0].accepted, true);
  assert.equal(out[0].new, true);
  assert.equal(head[0].new, undefined);
  const audit = classifyAudit(head, new Set());
  assert.equal(audit[0].new, true);
  assert.equal(audit[0].accepted, false);
});

test("git helpers: renames, changed lines, worktree", (t) => {
  const root = tempDir("webrig-git-", t);
  const sha = initRepo(root, { "a.txt": "1\n2\n3\n", "old.txt": "keep\n", ".env": "SECRET=1\n", "é.txt": "x\n" });
  assert.ok(isGitRepo(root));
  assert.ok(!isGitRepo(tempDir("webrig-nogit-", t)));
  assert.equal(isShallow(root), false);
  assert.equal(defaultBranch(root), "main");
  assert.equal(revParse(root, "HEAD"), sha);
  assert.equal(mergeBase(root, "main"), sha);
  assert.equal(revParse(root, "nope"), null);
  assert.equal(git(["rev-parse", "HEAD"], root).code, 0);

  execFileSync("git", ["mv", "old.txt", "new.txt"], { cwd: root });
  writeTree(root, { "a.txt": "1\nTWO\n3\n", ".env": "SECRET=2\n", "fresh.txt": "n\n", "é.txt": "y\n" });
  assert.deepEqual([...renamesSince(root, sha)], [["old.txt", "new.txt"]]);
  const ch = changedLines(root, sha);
  assert.deepEqual([...ch.get("a.txt")], [2]);
  assert.equal(ch.get("fresh.txt"), null);
  assert.deepEqual([...ch.get("é.txt")], [1]);
  assert.ok(!ch.has(".env"));
  assert.ok(secretExcludePathspecs().includes(":(exclude,glob,icase)**/.env*"));

  const wt = addWorktree(root, sha);
  assert.ok(existsSync(wt));
  removeWorktree(root, wt);
  assert.ok(!existsSync(wt));
  removeWorktree(root, wt);
  const list = execFileSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).trim().split("\n");
  assert.equal(list.length, 1);
});

const chg = (file, set) => new Map([["api", new Map([[file, set]])]]);

test("new duplicate inserted above an old one is new; added below keeps old existing", () => {
  const base = [r({ line: 10 })];
  const above = classify([r({ line: 5 }), r({ line: 11 })], base, ctx({ changed: chg("src/a.ts", new Set([5])) }));
  assert.deepEqual(above.map((x) => x.new), [true, false]);
  const below = classify([r({ line: 10 }), r({ line: 20 })], base, ctx({ changed: chg("src/a.ts", new Set([20])) }));
  assert.deepEqual(below.map((x) => x.new), [false, true]);
});

test("file-level finding counts as changed when its file changed", () => {
  const f = r({ line: null, evidence: null });
  const h = { ...f, evidence: "a" };
  assert.equal(classify([h], [f], ctx({ changed: chg("src/a.ts", new Set([4])) }))[0].new, true);
  assert.equal(classify([h], [f], ctx({ changed: chg("src/a.ts", null) }))[0].new, true);
  assert.equal(classify([h], [f], ctx())[0].new, false);
});

test("location-less matching is per repo", () => {
  const f = r({ id: "invariant.x", file: null, line: null, evidence: null });
  assert.equal(classify([f], [{ ...f, repo: "web" }], ctx())[0].new, true);
});

test("changedLines survives removed '-- ' and added '++ ' lines", (t) => {
  const root = tempDir("webrig-git-", t);
  const sql = ["-- c1", "2", "3", "4", "5", "6", "7", "8", "9"].join("\n") + "\n";
  const sha = initRepo(root, { "q.sql": sql, "p.txt": "1\n2\n3\n" });
  writeTree(root, { "q.sql": sql.replace("-- c1\n", "").replace("\n9\n", "\nNINE\n"), "p.txt": "ONE\n2\n3\n++ x\n" });
  const ch = changedLines(root, sha);
  assert.deepEqual([...ch.get("q.sql")], [8]);
  assert.deepEqual([...ch.get("p.txt")], [1, 4]);
});

test("changedLines handles spaces, tabs and quotes in paths", (t) => {
  const root = tempDir("webrig-git-", t);
  const names = ["sp ace.txt", "é ü.txt"];
  if (process.platform !== "win32") names.push("ta\tb.txt", 'qu"ote.txt');
  const sha = initRepo(root, Object.fromEntries(names.map((n) => [n, "1\n2\n"])));
  writeTree(root, Object.fromEntries(names.map((n) => [n, "1\nX\n"])));
  const ch = changedLines(root, sha);
  for (const n of names) assert.deepEqual([...ch.get(n)], [2], n);
});

test("unstaged rename is followed and the real index is untouched", (t) => {
  const root = tempDir("webrig-git-", t);
  const sha = initRepo(root, { "old.txt": "a\nb\nc\n" });
  renameSync(root + "/old.txt", root + "/new.txt");
  writeTree(root, { "brand.txt": "z\n" });
  const staged = () => execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: root, encoding: "utf8" });
  const before = staged();
  assert.deepEqual([...renamesSince(root, sha)], [["old.txt", "new.txt"]]);
  const ch = changedLines(root, sha);
  assert.equal(ch.get("brand.txt"), null);
  assert.equal(ch.get("new.txt")?.size, 0);
  assert.equal(staged(), before);
  assert.ok(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).includes("?? brand.txt"));
});

test("secret files are excluded case-insensitively", (t) => {
  const root = tempDir("webrig-git-", t);
  const sha = initRepo(root, { "a.txt": "1\n" });
  writeTree(root, { ".ENV": "S=1\n", "a.txt": "2\n" });
  const ch = changedLines(root, sha);
  assert.ok(!ch.has(".ENV"));
  assert.ok(ch.has("a.txt"));
});

test("re-indented finding on a changed line stays existing", () => {
  const base = [r({ line: 10, evidence: "bad()" })];
  const head = [r({ line: 10, evidence: "    bad()" })];
  assert.equal(classify(head, base, ctx({ changed: chg("src/a.ts", new Set([10])) }))[0].new, false);
});

test("changedLines ignores diff.mnemonicPrefix", (t) => {
  const root = tempDir("webrig-git-", t);
  const sha = initRepo(root, { "a.txt": "1\n2\n" });
  execFileSync("git", ["config", "diff.mnemonicPrefix", "true"], { cwd: root });
  writeTree(root, { "a.txt": "1\nX\n" });
  assert.deepEqual([...changedLines(root, sha).get("a.txt")], [2]);
});
