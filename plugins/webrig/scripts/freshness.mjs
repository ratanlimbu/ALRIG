// Profile freshness: schema version, reachable repos, profiled paths that still exist. Node 22+.
import { SUPPORTED_SCHEMA, parseRef, filesForRef, isPlanned } from "./lib/profile.mjs";
import { globBase } from "./lib/glob.mjs";

const PROTOCOLS = new Set(["node", "jsr", "npm", "bun"]);

const stale = (repo, evidence, reason) =>
  ({ id: "profile.stale", status: "UNVERIFIED", reason, repo, file: null, line: null, evidence });

const strings = (v) => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

/** Ref-shaped values of one key, as [keyPath, ref]. Tier names (no ":") are skipped. */
function refsOf(value, keyPath, out) {
  const list = Array.isArray(value) ? value : [value];
  list.forEach((v, i) => {
    for (const s of strings(v)) {
      if (!s.includes(":")) continue;
      out.push([Array.isArray(value) ? `${keyPath}[${i}]` : keyPath, s]);
    }
  });
}

function collectRefs(profile) {
  const out = [];
  (profile.invariants ?? []).forEach((inv, i) => {
    if (!inv || typeof inv !== "object") return;
    const p = `invariants[${i}]`;
    for (const k of ["client", "module", "allowedIn", "bannedIn", "in", "exceptIn"]) {
      if (inv[k] !== undefined && inv[k] !== null) refsOf(inv[k], `${p}.${k}`, out);
    }
  });
  (profile.forbidden ?? []).forEach((f, i) => {
    if (!f || typeof f !== "object") return;
    for (const k of ["in", "exceptIn"]) {
      if (f[k] !== undefined && f[k] !== null) refsOf(f[k], `forbidden[${i}].${k}`, out);
    }
  });
  (profile.architecture?.sources ?? []).forEach((s, i) => {
    if (s && typeof s.path === "string") refsOf(s.path, `architecture.sources[${i}].path`, out);
  });
  if (typeof profile.specs?.dir === "string") refsOf(profile.specs.dir, "specs.dir", out);
  // The keys the v0.2 checks read.
  const keyed = [
    ["contract", ["path", "handlersPath"]],
    ["errors", ["mapPath", "codesPath", "renderPath"]],
    ["identity", ["bindingPath"]],
    ["sharedState", ["interface", "contractTests"]],
  ];
  for (const [group, keys] of keyed) {
    const g = profile[group];
    if (!g || typeof g !== "object") continue;
    for (const k of keys) if (g[k] !== undefined && g[k] !== null) refsOf(g[k], `${group}.${k}`, out);
  }
  (Array.isArray(profile.identity?.keyedCalls) ? profile.identity.keyedCalls : []).forEach((c, i) => {
    if (c && typeof c.module === "string") refsOf(c.module, `identity.keyedCalls[${i}].module`, out);
  });
  (Array.isArray(profile.legacy) ? profile.legacy : []).forEach((l, i) => {
    if (l && l.paths !== undefined && l.paths !== null) refsOf(l.paths, `legacy[${i}].paths`, out);
  });
  return out;
}

/**
 * @param {import("./lib/profile.mjs").Workspace} ws
 * @returns {{ fatal: string|null, results: import("./lib/profile.mjs").Result[] }}
 */
export function checkFreshness(ws) {
  const profile = ws.profile ?? {};
  const schema = profile.schemaVersion;
  if (Number.isInteger(schema) && schema > SUPPORTED_SCHEMA) {
    return { fatal: `This profile was written by a newer WEBRIG (schema ${schema}); update the plugin and run again.`, results: [] };
  }
  const results = [];
  if (!Number.isInteger(schema) || schema < 1) {
    const shown = schema === undefined ? "missing" : JSON.stringify(schema);
    results.push(stale(null, "schemaVersion",
      `The profile's schemaVersion is ${shown}, not a schema number, so it is read as schema ${SUPPORTED_SCHEMA}; set it to ${SUPPORTED_SCHEMA} or run /webrig:scan.`));
  }
  for (const repo of ws.repos) {
    if (!repo.exists) {
      results.push(stale(repo.id, `repos[${repo.id}]`,
        `The profile names repo ${repo.id}, which was not found at ${repo.root}, so its paths are not checked; pass --repo ${repo.id}=<path> or correct the profile.`));
    }
  }
  const planned = strings(profile.planned);
  const seen = new Set();
  for (const [keyPath, ref] of collectRefs(profile)) {
    if (seen.has(ref)) continue;
    let parsed;
    try { parsed = parseRef(ref); } catch { continue; }
    if (PROTOCOLS.has(parsed.repoId)) continue;
    seen.add(ref);
    const repo = ws.repos.find((r) => r.id === parsed.repoId);
    if (!repo) {
      results.push(stale(null, keyPath,
        `Path ${ref} names repo ${parsed.repoId}, which is not in the profile. Run /webrig:scan or correct the path.`));
      continue;
    }
    if (!repo.exists) continue;
    if (filesForRef(ws, ref).files.length > 0) continue;
    if (planned.includes(ref) || isPlanned(ws, repo.id, globBase(parsed.glob))) continue;
    results.push(stale(repo.id, keyPath,
      `${ref} in ${keyPath} matches no file. Run /webrig:scan, or add it to planned if it does not exist yet.`));
  }
  planned.forEach((ref, i) => {
    let parsed;
    try { parsed = parseRef(ref); } catch { return; }
    const repo = ws.repos.find((r) => r.id === parsed.repoId);
    if (!repo || !repo.exists) return;
    if (filesForRef(ws, ref).files.length > 0) {
      results.push(stale(repo.id, `planned[${i}]`, `Planned path ${ref} exists now; remove it from planned.`));
    }
  });
  return { fatal: null, results };
}
