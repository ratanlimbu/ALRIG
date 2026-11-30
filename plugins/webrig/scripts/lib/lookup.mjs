// Profile lookup by target path (design section 16). fs calls only, never spawns git, never throws.
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { parseProfileText } from "./profile.mjs";
import { defaultCaseInsensitive, toPosix } from "./glob.mjs";

const NEGATIVE_TTL_MS = 60 * 1000;
const PROFILE_REL = join(".claude", "webrig.json");

function real(p) {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

/** Real path of the nearest existing ancestor plus the non-existing remainder. */
function realish(p) {
  const abs = resolve(p);
  if (existsSync(abs)) return real(abs);
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(realish(parent), abs.slice(parent.length).replace(/^[\/]+/, ""));
}

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function key(p) {
  const s = toPosix(resolve(p)).replace(/\/+$/, "");
  return defaultCaseInsensitive() ? s.toLowerCase() : s;
}

/** Nearest ancestor (or the directory itself) holding `.git`, or null. */
export function findRepoRoot(dir) {
  try {
    let cur = resolve(dir);
    for (;;) {
      if (existsSync(join(cur, ".git"))) return cur;
      const parent = dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  } catch {
    return null;
  }
}

/** For a worktree, the main checkout; otherwise repoRoot itself. */
export function mainRepoRoot(repoRoot) {
  try {
    const dotGit = join(repoRoot, ".git");
    if (!statSync(dotGit).isFile()) return repoRoot;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
    if (!m) return repoRoot;
    const gitdir = resolve(repoRoot, m[1]);
    const c = readFileSync(join(gitdir, "commondir"), "utf8").trim();
    if (!c) return repoRoot;
    const common = real(isAbsolute(c) ? c : resolve(gitdir, c));
    return dirname(common);
  } catch {
    return repoRoot;
  }
}

/** @param {{ cwd: string, tool_name?: string, tool_input?: object }} input */
export function targetOf(input) {
  const cwd = input?.cwd ?? process.cwd();
  const ti = input?.tool_input ?? {};
  const raw = [ti.file_path, ti.notebook_path, ti.path].find((v) => typeof v === "string" && v !== "");
  return raw ? resolve(cwd, raw) : resolve(cwd);
}

function mtimeOf(p) {
  try { return statSync(p).mtimeMs; } catch { return null; }
}

function upwardProfile(from) {
  let cur = from;
  for (;;) {
    const p = join(cur, PROFILE_REL);
    if (mtimeOf(p) !== null) return p;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function siblingProfile(main) {
  const parent = dirname(main);
  if (parent === main) return null;
  let names;
  try { names = readdirSync(parent, { withFileTypes: true }); } catch { return null; }
  const want = key(real(main));
  for (const ent of names.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const dir = join(parent, ent.name);
    if (!ent.isDirectory() && !isDir(dir)) continue;
    const pp = join(dir, PROFILE_REL);
    try {
      if (mtimeOf(pp) === null) continue;
      const { profile } = parseProfileText(readFileSync(pp, "utf8"));
      if (!profile || !Array.isArray(profile.repos)) continue;
      for (const r of profile.repos) {
        if (r && typeof r.path === "string" && key(real(resolve(dir, r.path))) === want) return pp;
      }
    } catch { /* skip */ }
  }
  return null;
}

function cacheFile(repoRoot, cacheDir) {
  const dir = cacheDir ?? process.env.CLAUDE_PLUGIN_DATA ?? join(tmpdir(), "webrig");
  return join(dir, `lookup-${createHash("sha1").update(key(repoRoot)).digest("hex")}.json`);
}

function readCache(file, now) {
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c.profile === null) return typeof c.at === "number" && now - c.at < NEGATIVE_TTL_MS && now >= c.at ? { hit: true, profile: null } : null;
    if (typeof c.profile === "string" && mtimeOf(c.profile) === c.mtimeMs) return { hit: true, profile: c.profile };
  } catch { /* ignore */ }
  return null;
}

function writeCache(file, profile, now) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ profile, mtimeMs: profile ? mtimeOf(profile) : null, at: now }));
  } catch { /* ignore */ }
}

/** @returns {string|null} absolute path of the governing .claude/webrig.json */
export function findProfile(target, opts = {}) {
  try {
    const now = opts.now ?? Date.now();
    const abs = realish(target);
    const start = isDir(abs) ? abs : dirname(abs);
    const startDir = isDir(start) ? start : realish(start);
    const repoRoot = findRepoRoot(startDir) ?? startDir;
    const file = cacheFile(repoRoot, opts.cacheDir);
    const cached = readCache(file, now);
    if (cached) return cached.profile;
    const found = upwardProfile(repoRoot) ?? siblingProfile(mainRepoRoot(repoRoot));
    writeCache(file, found, now);
    return found;
  } catch {
    return null;
  }
}
