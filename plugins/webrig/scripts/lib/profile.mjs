// Profile loader, defaults, workspace resolution and refs. No dependencies; Node 22+.
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { matchGlob, defaultCaseInsensitive } from "./glob.mjs";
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

export function parseProfileText(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let data;
  try {
    data = JSON.parse(src);
  } catch (e) {
    const where = positionOf(src, e.message) ?? "unknown position";
    return { profile: null, error: `Profile is not valid JSON at ${where}: ${e.message}` };
  }
  if (!isObj(data)) {
    return { profile: null, error: "Profile is not valid JSON at line 1, column 1: the top level must be an object" };
  }
  const profile = { ...data };
  for (const [k, v] of Object.entries(DEFAULTS)) {
    if (profile[k] === undefined || profile[k] === null) profile[k] = clone(v);
    else if ((k === "policy" || k === "ci") && isObj(profile[k])) profile[k] = { ...clone(v), ...profile[k] };
  }
  return { profile, error: null };
}

export function loadProfile(profilePath) {
  let text;
  try {
    text = readFileSync(profilePath, "utf8");
  } catch (e) {
    return { profile: null, error: `Profile cannot be read at ${profilePath}: ${e.code ?? e.message}` };
  }
  return parseProfileText(text);
}

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/** @returns {import("./profile.mjs").Workspace} see constraints typedefs */
export function openWorkspace(profilePath, profile, opts = {}) {
  const overrides = opts.repoOverrides ?? {};
  const profileRepoRoot = resolve(dirname(profilePath), "..");
  const workspaceRoot = resolve(profileRepoRoot, profile.workspaceRoot ?? ".");
  const repos = (profile.repos ?? []).map((r) => {
    const root = overrides[r.id] ? resolve(overrides[r.id]) : resolve(profileRepoRoot, r.path ?? ".");
    return {
      id: r.id,
      root,
      tiers: Array.isArray(r.tiers) ? r.tiers : [],
      tierPaths: isObj(r.tierPaths) ? r.tierPaths : {},
      readOnly: r.readOnly === true,
      exists: isDir(root),
    };
  });
  return { profile, profilePath, profileRepoRoot, workspaceRoot, repos };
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

function globMatches(glob, rel) {
  const g = glob.replace(/\/+$/, "");
  const opts = { caseInsensitive: defaultCaseInsensitive() };
  if (matchGlob(g, rel, opts)) return true;
  const a = opts.caseInsensitive ? g.toLowerCase() : g;
  const b = opts.caseInsensitive ? rel.toLowerCase() : rel;
  return b === a || b.startsWith(a + "/");
}

export function filesForRef(ws, ref) {
  const { repoId, glob } = parseRef(ref);
  const repo = getRepo(ws, repoId);
  if (!repo.exists) return { repo, files: [] };
  return { repo, files: listRepoFiles(repo.root).filter((f) => globMatches(glob, f)) };
}

export function filesForTier(ws, tier) {
  return ws.repos.map((repo) => {
    if (!repo.exists) return { repo, files: [] };
    let files = listRepoFiles(repo.root);
    const sub = repo.tierPaths[tier];
    if (sub) files = files.filter((f) => globMatches(sub, f));
    return { repo, files };
  });
}

export function isPlanned(ws, repoId, relPath) {
  for (const ref of ws.profile.planned ?? []) {
    let p;
    try { p = parseRef(ref); } catch { continue; }
    if (p.repoId === repoId && globMatches(p.glob, relPath)) return true;
  }
  return false;
}
