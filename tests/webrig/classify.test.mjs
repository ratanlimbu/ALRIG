import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { classify, classifyAudit } from "../../plugins/webrig/scripts/lib/classify.mjs";
import { assignFingerprints } from "../../plugins/webrig/scripts/lib/fingerprint.mjs";
import {
  git, isGitRepo, isShallow, defaultBranch, mergeBase, revParse, addWorktree, removeWorktree,
  renamesSince, changedLines, secretExcludePathspecs,
} from "../../plugins/webrig/scripts/lib/git.mjs";
import { tempDir, initRepo, writeTree, commitAll } from "./helpers.mjs";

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
  assert.ok(secretExcludePathspecs().includes(":(exclude,glob)**/.env*"));

  const wt = addWorktree(root, sha);
  assert.ok(existsSync(wt));
  removeWorktree(root, wt);
  assert.ok(!existsSync(wt));
  removeWorktree(root, wt);
  const list = execFileSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).trim().split("\n");
  assert.equal(list.length, 1);
  commitAll(root, "x");
});
