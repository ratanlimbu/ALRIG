// Profile lookup by target path (design section 16). fs calls only, never spawns git, never throws.
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, isAbsolute } from "node:path";
import { parseProfileText, pathKey } from "./profile.mjs";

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

const key = (p) => pathKey(resolve(p));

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

/**
 * A function mapping a path inside the git worktree that holds `from` to the same path in that
 * worktree's main checkout, the repo's natural location, which the profile's secrets.files globs
 * are written against. Identity outside a linked worktree. Never throws.
 * @returns {(p: string) => string}
 */
export function naturalMapper(from) {
  const same = (p) => p;
  try {
    const abs = resolve(from);
    const repoRoot = findRepoRoot(isDir(abs) ? abs : dirname(abs));
    if (!repoRoot) return same;
    const main = mainRepoRoot(repoRoot);
    if (key(main) === key(repoRoot)) return same;
    return (p) => {
      const r = relative(repoRoot, p);
      return r === "" || r.startsWith("..") || isAbsolute(r) ? p : join(main, r);
    };
  } catch {
    return same;
  }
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

// Two 32-bit FNV-1a hashes name the cache file; node:crypto costs about 4 ms to load on the
// read guard's hot path. The entry stores its key and is used only when the key matches.
function fnv1a(text, seed) {
  let h = seed >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function cacheFile(repoRoot, cacheDir, kind = "lookup") {
  const dir = cacheDir ?? process.env.CLAUDE_PLUGIN_DATA ?? join(tmpdir(), "webrig");
  const k = key(repoRoot);
  return { file: join(dir, `${kind}-${fnv1a(k, 0x811c9dc5)}${fnv1a(k, 0x2166136)}.json`), key: k };
}

/**
 * True the first time it is asked about this profile at its current modification time, so a
 * guard says a profile problem once rather than on every call; records the answer in the lookup
 * cache directory. When that directory cannot be used it answers true every time. Never throws.
 */
export function noticeOnce(profilePath, opts = {}) {
  try {
    const entry = cacheFile(profilePath, opts.cacheDir, "notice");
    const mtimeMs = mtimeOf(profilePath);
    try {
      const c = JSON.parse(readFileSync(entry.file, "utf8"));
      if (c.key === entry.key && c.mtimeMs === mtimeMs) return false;
    } catch { /* not recorded yet */ }
    try {
      mkdirSync(dirname(entry.file), { recursive: true });
      writeFileSync(entry.file, JSON.stringify({ key: entry.key, mtimeMs }));
    } catch { /* cannot record: say it every time */ }
    return true;
  } catch {
    return true;
  }
}

function readCache({ file, key: k }, now) {
  try {
    const c = JSON.parse(readFileSync(file, "utf8"));
    if (c.key !== k) return null;
    if (c.profile === null) return typeof c.at === "number" && now - c.at < NEGATIVE_TTL_MS && now >= c.at ? { hit: true, profile: null } : null;
    if (typeof c.profile === "string" && mtimeOf(c.profile) === c.mtimeMs) return { hit: true, profile: c.profile };
  } catch { /* ignore */ }
  return null;
}

function writeCache({ file, key: k }, profile, now) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ key: k, profile, mtimeMs: profile ? mtimeOf(profile) : null, at: now }));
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
