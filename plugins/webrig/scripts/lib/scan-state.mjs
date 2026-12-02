// Shared per-run scan state for the static checks. Node 22+, no dependencies.
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseRef, refCovers, pathKey } from "./profile.mjs";
import { listRepoFiles, isSourceFile, readText } from "./files.mjs";
import { isSecretRepoFile, secretOptions } from "./secrets.mjs";
import { buildImportGraph, loadTypeScript, probeModule } from "./imports.mjs";
import { shapesOf } from "./js-shapes.mjs";

const isStr = (v) => typeof v === "string" && v !== "";

/**
 * Per-run state: each repo's files, secret filter, each file's text and Shapes and, on first
 * need, one shared import graph. `opts.parse(text, ts, "repoId:path")` replaces shapesOf (tests
 * count parses with it).
 */
export function scanState(ws, { parse = shapesOf } = {}) {
  const repos = ws.repos.filter((r) => r.exists);
  // secrets.files is matched at each repo's natural location, wherever the repo is checked out.
  const secretOpts = secretOptions(ws.profile, ws.workspaceRoot, ws.runtimeWorkspaceRoot);
  const fileLists = new Map();
  /** Repo-relative files of a repo that are not secret files. */
  const filesOf = (repo) => {
    if (!fileLists.has(repo.id)) {
      fileLists.set(repo.id, listRepoFiles(repo.root).filter((rel) => !isSecretRepoFile(repo.root, rel, [repo.naturalRoot, repo.runtimeNaturalRoot], secretOpts)));
    }
    return fileLists.get(repo.id);
  };
  const absOf = (repo, rel) => join(repo.root, ...rel.split("/"));

  /** { repoId, glob, repo, files } for a repoId:path ref; repo null when not profiled or missing. */
  const refFiles = (ref) => {
    let p;
    try { p = parseRef(ref); } catch { return null; }
    const repo = repos.find((r) => r.id === p.repoId) ?? null;
    if (!repo) return { ...p, repo: null, files: [] };
    const all = filesOf(repo);
    let files = all.filter((f) => refCovers(p.glob, f));
    if (!files.length) {
      // A module named without its extension: probe as an import would.
      const have = new Set(all.map((f) => pathKey(absOf(repo, f))));
      const hit = probeModule(absOf(repo, p.glob), (abs) => have.has(pathKey(abs)));
      if (hit) files = all.filter((f) => pathKey(absOf(repo, f)) === pathKey(hit));
    }
    return { ...p, repo, files };
  };

  /** Files in scope of entries (tier ids or repoId:path globs), as Map repoId -> Set rel. */
  const scopeFiles = (entries) => {
    const out = new Map(repos.map((r) => [r.id, new Set()]));
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (!isStr(entry)) continue;
      const r = refFiles(entry);
      if (r) {
        if (r.repo) for (const f of r.files) out.get(r.repo.id).add(f);
        continue;
      }
      for (const [id, files] of tierFiles(entry)) for (const f of files) out.get(id).add(f);
    }
    return out;
  };

  /** Files of each repo that hold a tier, narrowed to the repo's tierPaths entry; Map repoId -> Set rel. */
  const tierFiles = (tier) => {
    const out = new Map(repos.map((r) => [r.id, new Set()]));
    for (const repo of repos) {
      if (!repo.tiers.includes(tier)) continue;
      const sub = repo.tierPaths[tier];
      for (const f of filesOf(repo)) if (!isStr(sub) || refCovers(sub, f)) out.get(repo.id).add(f);
    }
    return out;
  };

  /** Design section 6.1 "held": a repo's tiers or tierPaths hold it; bc-standard and partner-api by bc.apps[].role and partners[]. */
  const holdsTier = (tier) => {
    if (ws.repos.some((r) => r.tiers.includes(tier) || Object.hasOwn(r.tierPaths, tier))) return true;
    if (tier === "bc-standard") return (ws.profile?.bc?.apps ?? []).some((a) => a?.role === tier);
    if (tier === "partner-api") return (ws.profile?.partners ?? []).length > 0;
    return false;
  };

  const tsAvailable = new Map(repos.map((repo) => {
    try {
      createRequire(join(repo.root, "package.json")).resolve("typescript");
      return [repo.id, true];
    } catch {
      return [repo.id, false];
    }
  }));

  const tsCache = new Map();
  /** The loaded TypeScript module of a repo, or null when the repo has none. */
  const tsFor = (repo) => {
    if (!tsCache.has(repo.id)) tsCache.set(repo.id, tsAvailable.get(repo.id) ? loadTypeScript(repo.root) : null);
    return tsCache.get(repo.id);
  };

  const fileSets = new Map();
  /** Text of a file that passed the secret gate, else null. */
  const readSource = (repo, rel) => {
    if (!fileSets.has(repo.id)) fileSets.set(repo.id, new Set(filesOf(repo)));
    return fileSets.get(repo.id).has(rel) ? readText(absOf(repo, rel)) : null;
  };

  const sources = new Map();
  /**
   * A file read once per scan state, through readSource: { repo, rel, abs, text, lines, shapes },
   * or null when it cannot be read. `lines` and `shapes` are computed on first use, so a check that
   * needs only lines never parses the file; Shapes are parsed once (with tsFor) and shared, read-only.
   */
  const sourceOf = (repo, rel) => {
    const k = `${repo.id}\u0000${rel}`;
    if (!sources.has(k)) {
      const text = readSource(repo, rel);
      sources.set(k, text === null ? null : lazySource(repo, rel, absOf(repo, rel), text, () => parse(text, tsFor(repo), `${repo.id}:${rel}`)));
    }
    return sources.get(k);
  };

  let graph = null;
  /** abs path -> { repo, rel } for every file in the graph. */
  const where = new Map();
  const getGraph = () => {
    if (graph) return graph;
    graph = new Map();
    const byKey = new Map();
    const packages = new Map();
    for (const repo of repos) {
      const files = filesOf(repo);
      const ts = tsFor(repo);
      for (const [abs, edges] of buildImportGraph(repo.root, files, ts)) {
        graph.set(abs, edges);
        byKey.set(pathKey(abs), abs);
      }
      for (const rel of files) if (isSourceFile(rel)) where.set(absOf(repo, rel), { repo, rel });
      const pkg = readPackageName(repo.root);
      if (pkg) packages.set(pkg, repo);
    }
    // Across repos: a file target in another repo takes that graph's spelling, and a package that
    // is another profiled repo resolves to its entry file.
    for (const edges of graph.values()) {
      for (const e of edges) {
        if (e.target.kind === "file") {
          e.target.path = byKey.get(pathKey(e.target.path)) ?? e.target.path;
        } else if (e.target.kind === "package" && packages.has(e.target.name)) {
          const hit = packageEntry(packages.get(e.target.name), e.specifier.slice(e.target.name.length), byKey);
          if (hit) e.target = { kind: "file", path: hit };
        }
      }
    }
    return graph;
  };

  return { repos, filesOf, absOf, refFiles, scopeFiles, tierFiles, holdsTier, tsAvailable, tsFor, getGraph, where, readSource, sourceOf };
}

/** A source file whose lines and Shapes are computed on first use, then kept. */
function lazySource(repo, rel, abs, text, parseText) {
  let lines = null;
  let shapes = null;
  return {
    repo, rel, abs, text,
    get lines() { return (lines ??= text.split(/\r\n|\r|\n/)); },
    get shapes() { return (shapes ??= parseText()); },
  };
}

function readPackageName(root) {
  const text = readText(join(root, "package.json"));
  if (text === null) return null;
  try {
    const name = JSON.parse(text.replace(/^\uFEFF/, "")).name;
    return isStr(name) ? name : null;
  } catch {
    return null;
  }
}

/** The graph file a package specifier names inside a profiled repo, or null. */
function packageEntry(repo, subpath, byKey) {
  const isFile = (abs) => byKey.has(pathKey(abs));
  const sub = subpath.replace(/^\/+/, "");
  const bases = [];
  if (sub) {
    bases.push(join(repo.root, ...sub.split("/")), join(repo.root, "src", ...sub.split("/")));
  } else {
    let pkg = {};
    try { pkg = JSON.parse((readText(join(repo.root, "package.json")) ?? "{}").replace(/^\uFEFF/, "")); } catch { pkg = {}; }
    const dot = pkg.exports && typeof pkg.exports === "object" ? pkg.exports["."] : pkg.exports;
    for (const field of [pkg.types, pkg.typings, pkg.source, pkg.module, pkg.main, typeof dot === "string" ? dot : null]) {
      if (isStr(field)) bases.push(join(repo.root, ...field.split("/")));
    }
    bases.push(join(repo.root, "src", "index"), join(repo.root, "index"));
  }
  for (const base of bases) {
    const hit = probeModule(base, isFile);
    if (hit) return byKey.get(pathKey(hit));
  }
  return null;
}

