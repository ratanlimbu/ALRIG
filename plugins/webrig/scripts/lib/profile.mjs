// Profile loader, defaults, workspace resolution and refs. No dependencies; Node 22+.
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { matchGlob, defaultCaseInsensitive, toPosix } from "./glob.mjs";
import { listRepoFiles } from "./files.mjs";

export const SUPPORTED_SCHEMA = 1;

export const DEFAULTS = {
  policy: { requireTests: "checks", quickMaxFiles: 3, maxParallelReviewers: 4, maxLenses: 8, maxSlices: 6, maxReviewRounds: 2 },
  ci: { format: "sarif", failOn: "new", failOnUnverified: false },
  forbidden: [],
  hotspots: [],
  accepted: [],
  planned: [],
  partners: [],
  invariants: [],
  secrets: { files: [] },
  tests: { simulator: null, e2e: null, load: null },
};

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const clone = (v) => JSON.parse(JSON.stringify(v));

function positionOf(text, message) {
  const m = /position (\d+)/.exec(message);
  if (!m) return null;
  const pos = Number(m[1]);
  const before = text.slice(0, pos);
  const line = before.split("\n").length;
  const column = pos - (before.lastIndexOf("\n") + 1) + 1;
  return `line ${line}, column ${column}`;
}

/** The parser's description of a JSON error, without its position or any quoted profile text. */
function describeJsonError(message) {
  const text = String(message);
  const trailing = text.includes(" after JSON at position ");
  const what = text.split(/ (?:in|after) JSON at position |, "/)[0].trim();
  const lower = what.charAt(0).toLowerCase() + what.slice(1);
  return trailing ? `${lower} after the JSON` : lower;
}

export function parseProfileText(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let data;
  try {
    data = JSON.parse(src);
  } catch (e) {
    const where = positionOf(src, e.message);
    const at = where ? ` at ${where}` : "";
    return { profile: null, error: `The profile is not valid JSON${at} (${describeJsonError(e.message)}); correct it and run again.` };
  }
  if (!isObj(data)) {
    return { profile: null, error: "The profile is not a JSON object; make its top level an object and run again." };
  }
  const profile = { ...data };
  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (profile[k] === undefined || profile[k] === null) profile[k] = clone(v);
    else if ((k === "policy" || k === "ci") && isObj(profile[k])) profile[k] = { ...clone(v), ...profile[k] };
  }
  return { profile, error: null };
}

/** Short reason from a loadProfile error, without the profile path, such as "not valid JSON at line 3, column 1". */
export function profileErrorReason(error) {
  const e = String(error ?? "");
  if (/^No profile was found|cannot be read/.test(e)) return "it cannot be read";
  if (/^The profile is not a JSON object/.test(e)) return "it is not a JSON object";
  const m = /^The profile is (not valid JSON(?: at line \d+, column \d+)?)/.exec(e);
  return m ? m[1] : "it is not valid JSON";
}

export function loadProfile(profilePath) {
  let text;
  try {
    text = readFileSync(profilePath, "utf8");
  } catch (e) {
    const error = e.code === "ENOENT"
      ? `No profile was found at ${profilePath}; check the path or run /webrig:scan to create one.`
      : `The profile at ${profilePath} cannot be read; check that it is a readable file.`;
    return { profile: null, error };
  }
  return parseProfileText(text);
}

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** Comparison key of a path: POSIX separators, no trailing slash, lower case where paths ignore case. */
export function pathKey(p) {
  const s = toPosix(String(p)).replace(/(.)\/+$/, "$1");
  return defaultCaseInsensitive() ? s.toLowerCase() : s;
}

// ---------------------------------------------------------------- natural location (fs calls only, never spawns git)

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
    const common = isAbsolute(c) ? c : resolve(gitdir, c);
    let real;
    try { real = realpathSync.native(common); } catch { real = resolve(common); }
    return dirname(real);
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
    if (pathKey(resolve(main)) === pathKey(resolve(repoRoot))) return same;
    return (p) => {
      const r = relative(repoRoot, p);
      return r === "" || r.startsWith("..") || isAbsolute(r) ? p : join(main, r);
    };
  } catch {
    return same;
  }
}

/** The workspace root a profile names, resolved against the repo that holds the profile. */
export function workspaceRootOf(profilePath, profile) {
  const ws = typeof profile?.workspaceRoot === "string" && profile.workspaceRoot !== "" ? profile.workspaceRoot : ".";
  return resolve(dirname(profilePath), "..", ws);
}

/**
 * @returns {import("./profile.mjs").Workspace} see constraints typedefs. secrets.files is matched
 * at the profile's natural location: when the profile is read in a linked git worktree of its
 * repo, the same profile in that repo's main checkout. So `workspaceRoot` is the one the profile
 * names there, and each repo also carries `naturalRoot`, where its profiled path puts it from
 * there, which secrets.files is matched against even when the repo is checked out elsewhere
 * (--repo, --ref, a base worktree, a worktree of the profile's repo). `runtimeWorkspaceRoot` and
 * each repo's `runtimeNaturalRoot` are the same, resolved where the profile was read; repo roots
 * are still resolved from there, and secrets.files is matched there too, so a natural location
 * resolved wrongly (the worktrees of a bare repository) never lets a secret file through.
 */
export function openWorkspace(profilePath, profile, opts = {}) {
  const overrides = opts.repoOverrides ?? {};
  const profileRepoRoot = resolve(dirname(profilePath), "..");
  const naturalProfilePath = naturalMapper(profilePath)(resolve(profilePath));
  const naturalRepoRoot = resolve(dirname(naturalProfilePath), "..");
  const workspaceRoot = workspaceRootOf(naturalProfilePath, profile);
  const runtimeWorkspaceRoot = workspaceRootOf(profilePath, profile);
  const repos = (profile.repos ?? []).map((r) => {
    const naturalRoot = resolve(naturalRepoRoot, r.path ?? ".");
    const runtimeNaturalRoot = resolve(profileRepoRoot, r.path ?? ".");
    const root = overrides[r.id] ? resolve(overrides[r.id]) : runtimeNaturalRoot;
    return {
      id: r.id,
      root,
      naturalRoot,
      runtimeNaturalRoot,
      tiers: Array.isArray(r.tiers) ? r.tiers : [],
      tierPaths: isObj(r.tierPaths) ? r.tierPaths : {},
      readOnly: r.readOnly === true,
      exists: isDir(root),
    };
  });
  return { profile, profilePath, profileRepoRoot, workspaceRoot, runtimeWorkspaceRoot, repos };
}

export function parseRef(ref) {
  const i = ref.indexOf(":");
  const id = i > 0 ? ref.slice(0, i) : "";
  if (i <= 0 || /^[A-Za-z]$/.test(id)) {
    throw new Error(`Path "${ref}" has no repo id; write it as repoId:path.`);
  }
  return { repoId: id, glob: ref.slice(i + 1) };
}

function getRepo(ws, repoId) {
  const repo = ws.repos.find((r) => r.id === repoId);
  if (!repo) throw new Error(`Repo "${repoId}" is not in the profile.`);
  return repo;
}

/**
 * True when the glob part of a profile ref covers the repo-relative path: a glob match, or the
 * glob names the file or a directory the path is under. A leading "./" is ignored; "" and "."
 * cover the whole repo.
 */
export function refCovers(glob, rel) {
  const g = toPosix(String(glob)).replace(/^\.\//, "").replace(/\/+$/, "");
  if (g === "" || g === ".") return true;
  const ci = defaultCaseInsensitive();
  if (matchGlob(g, rel, { caseInsensitive: ci })) return true;
  const a = ci ? g.toLowerCase() : g;
  const b = ci ? rel.toLowerCase() : rel;
  return b === a || b.startsWith(a + "/");
}

export function filesForRef(ws, ref) {
  const { repoId, glob } = parseRef(ref);
  const repo = getRepo(ws, repoId);
  if (!repo.exists) return { repo, files: [] };
  return { repo, files: listRepoFiles(repo.root).filter((f) => refCovers(glob, f)) };
}

/** Files of each repo whose tiers include `tier`, narrowed to that repo's tierPaths entry when it has one. */
export function filesForTier(ws, tier) {
  return ws.repos.filter((repo) => repo.tiers.includes(tier)).map((repo) => {
    if (!repo.exists) return { repo, files: [] };
    let files = listRepoFiles(repo.root);
    const sub = repo.tierPaths[tier];
    if (sub) files = files.filter((f) => refCovers(sub, f));
    return { repo, files };
  });
}

export function isPlanned(ws, repoId, relPath) {
  for (const ref of ws.profile.planned ?? []) {
    let p;
    try { p = parseRef(ref); } catch { continue; }
    if (p.repoId === repoId && refCovers(p.glob, relPath)) return true;
  }
  return false;
}

export const INVARIANT_KINDS = ["import-ban", "call-ban", "pattern-ban", "call-budget", "review", "command"];

const nonEmptyString = (v) => typeof v === "string" && v !== "";
// Specifier protocols that look like repoId:path but name packages.
const PROTOCOL_PREFIXES = new Set(["node", "jsr", "npm", "bun"]);
const isRef = (v) => {
  try { parseRef(v); return true; } catch { return false; }
};

/**
 * Problems with the profile's invariants and forbidden entries (design section 5.5), one short
 * phrase each, such as `forbidden[2].pattern is not a valid regular expression`. Blocking
 * problems mean the rule cannot be applied; advisory ones (a missing `source`) do not stop it,
 * since WEBRIG never refuses to run over a missing key (section 9.1).
 * @returns {{ blocking: string[], advisory: string[] }}
 */
export function validateRules(profile) {
  const problems = [];
  const advisory = [];
  const repoIds = Array.isArray(profile?.repos) ? new Set(profile.repos.map((r) => r?.id)) : null;
  /** A module or client written as repoId:path (a "/" after the colon, not a node:, jsr:, npm: or bun: specifier) whose repo is not profiled. */
  const unknownRepo = (v) => {
    if (!repoIds || !nonEmptyString(v)) return false;
    const i = v.indexOf(":");
    if (i <= 0) return false;
    const id = v.slice(0, i);
    return !PROTOCOL_PREFIXES.has(id) && v.slice(i + 1).includes("/") && isRef(v) && !repoIds.has(id);
  };
  const at = (where, key) => `${where}.${key}`;
  const needString = (e, where, key) => {
    if (!nonEmptyString(e[key])) problems.push(`${at(where, key)} must be a non-empty string`);
  };
  const needPattern = (e, where) => {
    if (!nonEmptyString(e.pattern)) return problems.push(`${at(where, "pattern")} must be a non-empty string`);
    let re;
    try { re = new RegExp(e.pattern); } catch { return problems.push(`${at(where, "pattern")} is not a valid regular expression`); }
    // A pattern that matches empty text matches everywhere, so it cannot mean what it says.
    if (re.test("")) problems.push(`${at(where, "pattern")} matches empty text`);
  };
  const needList = (e, where, key, { optional = false, refs = false } = {}) => {
    const v = e[key];
    if (v === undefined && optional) return;
    if (!Array.isArray(v) || !v.every(nonEmptyString)) return problems.push(`${at(where, key)} must be a list of strings`);
    if (refs) {
      const bad = v.findIndex((x) => !isRef(x));
      if (bad >= 0) problems.push(`${at(where, key)}[${bad}] must be written as repoId:path`);
    }
  };

  const invariants = profile?.invariants ?? [];
  if (!Array.isArray(invariants)) problems.push("invariants must be a list");
  else invariants.forEach((inv, i) => {
    const where = `invariants[${i}]`;
    if (!isObj(inv)) return problems.push(`${where} must be an object`);
    needString(inv, where, "id");
    if (!nonEmptyString(inv.source)) advisory.push(`${at(where, "source")} must be a non-empty string`);
    if (!INVARIANT_KINDS.includes(inv.kind)) {
      return problems.push(`${at(where, "kind")} must be one of ${INVARIANT_KINDS.join(", ")}`);
    }
    switch (inv.kind) {
      case "import-ban":
        needString(inv, where, "module");
        if (unknownRepo(inv.module)) problems.push(`${at(where, "module")} names an unknown repo`);
        needList(inv, where, "allowedIn", { refs: true });
        break;
      case "call-ban":
        if (!nonEmptyString(inv.client)) problems.push(`${at(where, "client")} must be a non-empty string`);
        else if (!isRef(inv.client)) problems.push(`${at(where, "client")} must be written as repoId:path`);
        else if (unknownRepo(inv.client)) problems.push(`${at(where, "client")} names an unknown repo`);
        needList(inv, where, "bannedIn", { refs: true });
        break;
      case "pattern-ban":
        needPattern(inv, where);
        needList(inv, where, "in");
        needList(inv, where, "exceptIn", { optional: true });
        break;
      case "call-budget":
        needString(inv, where, "plane");
        if (typeof inv.perRequest !== "number" || !Number.isFinite(inv.perRequest) || inv.perRequest < 0) {
          problems.push(`${at(where, "perRequest")} must be a number of calls`);
        }
        if (inv.command !== null && !nonEmptyString(inv.command)) {
          problems.push(`${at(where, "command")} must be a command or null`);
        }
        break;
      case "review":
        needString(inv, where, "rule");
        break;
      case "command":
        needString(inv, where, "repo");
        needString(inv, where, "command");
        break;
    }
  });

  const forbidden = profile?.forbidden ?? [];
  if (!Array.isArray(forbidden)) problems.push("forbidden must be a list");
  else forbidden.forEach((f, i) => {
    const where = `forbidden[${i}]`;
    if (!isObj(f)) return problems.push(`${where} must be an object`);
    needString(f, where, "id");
    needString(f, where, "rule");
    needPattern(f, where);
    needList(f, where, "in");
  });
  return { blocking: problems, advisory };
}
