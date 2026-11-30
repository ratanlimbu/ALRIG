// Git helpers for the static runner's base-versus-head comparison (DESIGN.md 6.1, 23.6).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SECRET_GLOBS } from "./secrets.mjs";

/** @param {string[]} args @param {string} cwd */
export function git(args, cwd) {
  const r = spawnSync("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: (r.stderr ?? "") + (r.error ? r.error.message : "") };
}

/** Pathspecs that keep secret files out of every diff. `.env.example` is excluded too (harmless). */
export function secretExcludePathspecs() {
  return DEFAULT_SECRET_GLOBS.map((g) => `:(exclude,glob)**/${g}`);
}

export const isGitRepo = (root) => git(["rev-parse", "--git-dir"], root).code === 0;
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

export function mergeBase(root, ref) {
  const r = git(["merge-base", "HEAD", ref], root);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Checks out `sha` detached in a fresh temp directory and returns its path. Throws if git refuses. */
export function addWorktree(root, sha) {
  const path = join(tmpdir(), "webrig-base-" + randomBytes(6).toString("hex"));
  const r = git(["worktree", "add", "--detach", path, sha], root);
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`);
  return path;
}

/** Never throws. */
export function removeWorktree(root, path) {
  try { git(["worktree", "remove", "--force", path], root); } catch { /* ignore */ }
  try { git(["worktree", "prune"], root); } catch { /* ignore */ }
}

/** Base path to head path, from rename detection against the working tree. @returns {Map<string,string>} */
export function renamesSince(root, baseSha) {
  const out = new Map();
  const r = git(["diff", "-M", "--name-status", "-z", baseSha, "--", ...secretExcludePathspecs()], root);
  if (r.code !== 0) return out;
  const f = r.stdout.split("\0");
  for (let i = 0; i < f.length;) {
    const s = f[i];
    if (!s) { i++; continue; }
    if (s[0] === "R" || s[0] === "C") {
      if (s[0] === "R" && f[i + 1] && f[i + 2]) out.set(f[i + 1], f[i + 2]);
      i += 3;
    } else i += 2;
  }
  return out;
}

/**
 * Head-side changed lines per file. A file mapped to `null` is wholly changed (untracked);
 * otherwise a Set of 1-based line numbers. Deleted lines add nothing.
 * @returns {Map<string, Set<number>|null>}
 */
export function changedLines(root, baseSha) {
  const out = new Map();
  const r = git(["diff", "-M", "-U0", "--no-color", "--no-ext-diff", baseSha, "--", ...secretExcludePathspecs()], root);
  if (r.code === 0) {
    let set = null;
    for (const line of r.stdout.split("\n")) {
      if (line.startsWith("+++ ")) {
        const p = line.slice(4).replace(/\r$/, "");
        if (p === "/dev/null") { set = null; continue; }
        const path = p.startsWith('"') ? JSON.parse(p).replace(/^b\//, "") : p.replace(/^b\//, "");
        set = out.get(path) ?? new Set();
        out.set(path, set);
      } else if (line.startsWith("--- ")) {
        set = null;
      } else if (set) {
        const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (m) {
          const start = Number(m[1]);
          const n = m[2] === undefined ? 1 : Number(m[2]);
          for (let k = 0; k < n; k++) set.add(start + k);
        }
      }
    }
  }
  const u = git(["ls-files", "-o", "--exclude-standard", "-z", "--", ...secretExcludePathspecs()], root);
  if (u.code === 0) for (const p of u.stdout.split("\0")) if (p) out.set(p, null);
  return out;
}
