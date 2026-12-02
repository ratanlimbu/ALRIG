// Git helpers for the static runner's base-versus-head comparison (DESIGN.md 6.1, 23.6).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { copyFileSync, existsSync, rmSync } from "node:fs";
import { DEFAULT_SECRET_GLOBS } from "./secrets.mjs";

/** @param {string[]} args @param {string} cwd */
export function git(args, cwd, env) {
  const r = spawnSync("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? r.error.message : "") };
}

/** Pathspecs that keep secret files out of every diff. `.env.example` is excluded too (harmless). */
export function secretExcludePathspecs() {
  return DEFAULT_SECRET_GLOBS.map((g) => `:(exclude,glob,icase)**/${g}`);
}

export const isGitRepo = (root) => git(["rev-parse", "--git-dir"], root).code === 0;
/**
 * Path of `root` below the top folder of its git repository ("" at the top folder, "web/" one
 * folder down), or null when git cannot tell (not a repository, or the folder is missing).
 * @returns {string|null}
 */
export function showPrefix(root) {
  const r = git(["rev-parse", "--show-prefix"], root);
  return r.code === 0 ? r.stdout.trim() : null;
}

export const isShallow = (root) => git(["rev-parse", "--is-shallow-repository"], root).stdout.trim() === "true";

/** @returns {string|null} sha */
export function revParse(root, ref) {
  const r = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], root);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

export function defaultBranch(root) {
  const sym = git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], root);
  if (sym.code === 0 && sym.stdout.trim()) {
    const ref = sym.stdout.trim().replace(/^refs\/remotes\//, "");
    if (revParse(root, ref)) return ref;
  }
  for (const ref of ["origin/main", "origin/master", "main", "master"]) {
    if (revParse(root, ref)) return ref;
  }
  return null;
}

/**
 * True when the checkout at `root` has HEAD at its default branch tip (section 17: a sibling
 * there, with no --ref, is unpaired). False when either commit cannot be resolved.
 */
export function atDefaultTip(root) {
  const branch = defaultBranch(root);
  const head = revParse(root, "HEAD");
  return head !== null && branch !== null && head === revParse(root, branch);
}

export function mergeBase(root, ref) {
  const r = git(["merge-base", "HEAD", ref], root);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * Checks out `sha` detached in a fresh directory under `parent` (default: the system temp
 * directory) and returns its path. Throws if git refuses.
 */
export function addWorktree(root, sha, parent = tmpdir()) {
  const path = join(parent, "webrig-base-" + randomBytes(6).toString("hex"));
  const r = git(["worktree", "add", "--detach", path, sha], root);
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);
  return path;
}

/** Never throws. */
export function removeWorktree(root, path) {
  try { git(["worktree", "remove", "--force", path], root); } catch { /* ignore */ }
  try { git(["worktree", "prune"], root); } catch { /* ignore */ }
}

/**
 * Runs `fn(env)` where `env` points git at a temporary copy of the index with every non-ignored
 * file marked intent-to-add, so unstaged renames and untracked files show up in a diff. The
 * user's own index is never touched.
 */
function withTempIndex(root, fn) {
  const tmp = join(tmpdir(), "webrig-index-" + randomBytes(6).toString("hex"));
  try {
    const ip = git(["rev-parse", "--git-path", "index"], root).stdout.trim();
    if (ip) {
      const real = resolve(root, ip);
      if (existsSync(real)) copyFileSync(real, tmp);
    }
    const env = { GIT_INDEX_FILE: tmp };
    git(["add", "-N", "-A"], root, env);
    return fn(env);
  } finally {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

// Fixed options so user git config (mnemonic prefixes, external diff, colour) cannot change parsing.
const DIFF_OPTS = ["--src-prefix=a/", "--dst-prefix=b/", "--no-ext-diff", "--no-color"];

const nameStatus = (root, baseSha, env) =>
  git(["diff", ...DIFF_OPTS, "-M", "--name-status", "-z", baseSha, "--", ...secretExcludePathspecs()], root, env);

/** Walks `--name-status -z` output: calls `cb(status, path, oldPath)` per entry. */
function eachStatus(stdout, cb) {
  const f = stdout.split("\0");
  for (let i = 0; i < f.length;) {
    const s = f[i];
    if (!s) { i++; continue; }
    if (s[0] === "R") { cb("R", f[i + 2], f[i + 1]); i += 3; } else { cb(s[0], f[i + 1], null); i += 2; }
  }
}

/** Base path to head path, from rename detection against the working tree. @returns {Map<string,string>} */
export function renamesSince(root, baseSha) {
  const out = new Map();
  const r = withTempIndex(root, (env) => nameStatus(root, baseSha, env));
  if (r.code === 0) eachStatus(r.stdout, (s, path, old) => { if (s === "R" && path && old) out.set(old, path); });
  return out;
}

/** Decodes a git C-style quoted path (octal bytes read as UTF-8). Returns null on failure. */
function unquotePath(q) {
  try {
    const bytes = [];
    const body = q.slice(1, -1);
    const esc = { t: 9, n: 10, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c !== "\\") { for (const b of Buffer.from(c, "utf8")) bytes.push(b); continue; }
      const n = body[++i];
      if (n !== undefined && /[0-7]/.test(n)) {
        let o = n;
        while (o.length < 3 && /[0-7]/.test(body[i + 1] ?? "")) o += body[++i];
        bytes.push(parseInt(o, 8) & 255);
      } else if (n !== undefined && Object.hasOwn(esc, n)) bytes.push(esc[n]);
      else return null;
    }
    return Buffer.from(bytes).toString("utf8");
  } catch { return null; }
}

function headPath(raw) {
  let p = raw.replace(/[\t\r]+$/, "");
  if (p.startsWith('"')) { p = unquotePath(p); if (p === null) return null; }
  return p.startsWith("b/") ? p.slice(2) : p;
}

/**
 * Head-side changed lines per file. A file mapped to `null` is wholly changed (added or
 * untracked); otherwise a Set of 1-based line numbers. Deleted lines add nothing. Unstaged
 * renames are followed, so a moved file keeps only its edited lines.
 * @returns {Map<string, Set<number>|null>}
 */
export function changedLines(root, baseSha) {
  const out = new Map();
  const { diff, ns } = withTempIndex(root, (env) => ({
    diff: git(["diff", ...DIFF_OPTS, "-M", "-U0", baseSha, "--", ...secretExcludePathspecs()], root, env),
    ns: nameStatus(root, baseSha, env),
  }));
  if (diff.code === 0) {
    let set = null;
    let inHeader = false;
    for (const line of diff.stdout.split("\n")) {
      if (line.startsWith("diff --git ")) { inHeader = true; set = null; continue; }
      if (inHeader) {
        if (line.startsWith("+++ ")) {
          inHeader = false;
          const p = line.slice(4);
          const path = p.startsWith("/dev/null") ? null : headPath(p);
          if (path !== null) { set = out.get(path) ?? new Set(); out.set(path, set); }
        }
        continue;
      }
      if (set && line.startsWith("@@")) {
        const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (m) {
          const start = Number(m[1]);
          const n = m[2] === undefined ? 1 : Number(m[2]);
          for (let k = 0; k < n; k++) set.add(start + k);
        }
      }
    }
  }
  if (ns.code === 0) eachStatus(ns.stdout, (s, path) => {
    if (!path) return;
    if (s === "A") out.set(path, null);
    else if (s === "R" && !out.has(path)) out.set(path, new Set());
  });
  return out;
}
