// Invariant scanner for the static runner (design sections 5.5 and 23.8). Node 22+, no dependencies.
// Reports the profile's invariants and forbidden entries against the working tree of every
// profiled repo that exists: import-ban and call-ban through the module import graph, pattern-ban
// and forbidden by regular expression, command and call-budget by running the project command.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { parseRef, isPlanned, validateRules } from "./lib/profile.mjs";
import { listRepoFiles, isSourceFile, readText } from "./lib/files.mjs";
import { isSecretPath, redact } from "./lib/secrets.mjs";
import { matchGlob, defaultCaseInsensitive } from "./lib/glob.mjs";
import { buildImportGraph, findChain, loadTypeScript, isRelativeSpecifier, probeModule } from "./lib/imports.mjs";

/** @typedef {import("./lib/profile.mjs").Workspace} Workspace */

const COMMAND_TIMEOUT_MINUTES = 10;
const COMMAND_TIMEOUT_MS = COMMAND_TIMEOUT_MINUTES * 60 * 1000;
const MAX_REASON = 200;
const MAX_EVIDENCE = 300;
const ci = defaultCaseInsensitive();
const pathKey = (p) => (ci ? p.toLowerCase() : p);
const isStr = (v) => typeof v === "string" && v !== "";

function result(id, status, reason, at = {}) {
  return { id, status, reason, repo: at.repo ?? null, file: at.file ?? null, line: at.line ?? null, evidence: at.evidence ?? null };
}

const withSource = (inv) => (isStr(inv.source) ? `${inv.id} (${inv.source})` : inv.id);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Glob match, or the glob names a file or directory the path is, or is under (as profile refs do). */
function globCovers(glob, rel) {
  const g = glob.replace(/^\.\//, "").replace(/\/+$/, "");
  if (g === "" || g === ".") return true;
  if (matchGlob(g, rel, { caseInsensitive: ci })) return true;
  const a = ci ? g.toLowerCase() : g;
  const b = ci ? rel.toLowerCase() : rel;
  return b === a || b.startsWith(a + "/");
}

/** Per-run state: each repo's files, secret filter and, on first need, one shared import graph. */
function scanState(ws) {
  const repos = ws.repos.filter((r) => r.exists);
  const secretFiles = Array.isArray(ws.profile.secrets?.files) ? ws.profile.secrets.files.filter(isStr) : [];
  const secretOpts = { extraGlobs: secretFiles, workspaceRoot: ws.workspaceRoot };
  const fileLists = new Map();
  /** Repo-relative files of a repo that are not secret files. */
  const filesOf = (repo) => {
    if (!fileLists.has(repo.id)) {
      fileLists.set(repo.id, listRepoFiles(repo.root).filter((rel) => !isSecretPath(join(repo.root, ...rel.split("/")), secretOpts)));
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
    let files = all.filter((f) => globCovers(p.glob, f));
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
      for (const repo of repos) {
        if (!repo.tiers.includes(entry)) continue;
        const sub = repo.tierPaths[entry];
        for (const f of filesOf(repo)) if (!isStr(sub) || globCovers(sub, f)) out.get(repo.id).add(f);
      }
    }
    return out;
  };

  const tsAvailable = new Map(repos.map((repo) => {
    try {
      createRequire(join(repo.root, "package.json")).resolve("typescript");
      return [repo.id, true];
    } catch {
      return [repo.id, false];
    }
  }));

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
      const ts = tsAvailable.get(repo.id) ? loadTypeScript(repo.root) : null;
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

  return { repos, filesOf, absOf, refFiles, scopeFiles, tsAvailable, getGraph, where };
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

/** UNVERIFIED for a ref that names nothing yet: planned when under the profile's planned list. */
function missing(ws, id, ref) {
  let p = null;
  try { p = parseRef(ref); } catch { p = null; }
  const planned = p ? isPlanned(ws, p.repoId, p.glob) : false;
  return result(id, "UNVERIFIED", planned ? "planned" : "target missing", { repo: p?.repoId ?? null, evidence: ref });
}

const byLocation = (a, b) =>
  (a.repo ?? "").localeCompare(b.repo ?? "") || (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0);

/** The text of a line, trimmed, redacted and clipped for evidence. */
function evidenceLine(text, line) {
  const raw = (text.split("\n")[line - 1] ?? "").replace(/\r$/, "").trim();
  return clip(redact(raw), MAX_EVIDENCE);
}

// ---------------------------------------------------------------- kinds

function importBan(ws, st, inv) {
  const id = `invariant.${inv.id}`;
  const out = [];
  const module = inv.module;
  let p = null;
  try { p = parseRef(module); } catch { p = null; }
  const asPath = p && ws.repos.some((r) => r.id === p.repoId);

  let moduleSet = null;
  if (asPath) {
    const m = st.refFiles(module);
    if (!m.repo || !m.files.length) return [missing(ws, id, module)];
    moduleSet = new Set(m.files.map((f) => st.absOf(m.repo, f)));
  }
  const hits = asPath
    ? (e) => e.target.kind === "file" && moduleSet.has(e.target.path)
    : (e) => !isRelativeSpecifier(e.specifier) && (e.specifier === module || e.specifier.startsWith(module + "/"));

  const allowed = new Set();
  for (const ref of inv.allowedIn) {
    const a = st.refFiles(ref);
    if (!a?.repo || !a.files.length) { out.push(missing(ws, id, ref)); continue; }
    for (const f of a.files) allowed.add(st.absOf(a.repo, f));
  }

  const reason = inv.allowedIn.length
    ? `This file imports ${module}, which invariant ${withSource(inv)} allows only in ${inv.allowedIn.join(", ")}. Move the code there or change the invariant.`
    : `This file imports ${module}, which invariant ${withSource(inv)} does not allow anywhere. Remove the import or change the invariant.`;
  const graph = st.getGraph();
  const fails = [];
  for (const [abs, edges] of graph) {
    if (allowed.has(abs) || moduleSet?.has(abs)) continue;
    let text = null;
    for (const e of edges) {
      if (!hits(e)) continue;
      text ??= readText(abs) ?? "";
      const { repo, rel } = st.where.get(abs);
      fails.push(result(id, "FAIL", reason, { repo: repo.id, file: rel, line: e.line, evidence: evidenceLine(text, e.line) }));
    }
  }
  out.push(...fails.sort(byLocation));
  if (!out.length) out.push(result(id, "PASS", `No file outside the allowed paths imports ${module}.`));
  return out;
}

function callBan(ws, st, inv) {
  const id = `invariant.${inv.id}`;
  const client = st.refFiles(inv.client);
  if (!client?.repo || !client.files.length) return [missing(ws, id, inv.client)];
  const clientSet = new Set(client.files.map((f) => st.absOf(client.repo, f)));
  const isTarget = (t) => t.kind === "file" && clientSet.has(t.path);

  const banned = new Set();
  for (const ref of inv.bannedIn) {
    const b = st.refFiles(ref);
    if (b?.repo) for (const f of b.files) if (isSourceFile(f)) banned.add(st.absOf(b.repo, f));
  }

  const graph = st.getGraph();
  const reason = `This file reaches ${inv.client} through its imports, which invariant ${withSource(inv)} bans in ${inv.bannedIn.join(", ")}. Make the call outside those paths or change the invariant.`;
  const fails = [];
  for (const abs of banned) {
    if (clientSet.has(abs) || !graph.has(abs)) continue;
    const chain = findChain(graph, abs, isTarget);
    if (!chain) continue;
    const first = st.where.get(abs);
    const repoIds = new Set([client.repo.id, ...chain.map((c) => st.where.get(c)?.repo.id)]);
    const show = (c) => {
      const w = st.where.get(c);
      return repoIds.size > 1 ? `${w.repo.id}:${w.rel}` : w.rel;
    };
    const edges = graph.get(abs);
    const edge = chain.length > 1 ? edges.find((e) => e.target.kind === "file" && e.target.path === chain[1]) : edges.find((e) => isTarget(e.target));
    fails.push(result(id, "FAIL", reason, { repo: first.repo.id, file: first.rel, line: edge?.line ?? null, evidence: chain.map(show).join(" -> ") }));
  }
  if (!fails.length) return [result(id, "PASS", `No banned path reaches ${inv.client} through its imports.`)];
  return fails.sort(byLocation);
}

function patternScan(st, id, entry, reason) {
  const re = new RegExp(entry.pattern, "g");
  const inScope = st.scopeFiles(entry.in);
  const except = st.scopeFiles(entry.exceptIn);
  const fails = [];
  for (const repo of st.repos) {
    for (const rel of inScope.get(repo.id)) {
      if (except.get(repo.id).has(rel)) continue;
      const text = readText(st.absOf(repo, rel));
      if (text === null || text.includes("\0")) continue;
      re.lastIndex = 0;
      let lines = null;
      for (const m of text.matchAll(re)) {
        lines ??= lineStarts(text);
        const line = lineAt(lines, m.index);
        fails.push(result(id, "FAIL", reason, { repo: repo.id, file: rel, line, evidence: evidenceLine(text, line) }));
      }
    }
  }
  return fails.sort(byLocation);
}

function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(starts, index) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= index) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

function patternBan(st, inv) {
  const id = `invariant.${inv.id}`;
  const reason = `This text matches a pattern that invariant ${withSource(inv)} bans in ${inv.in.join(", ")}. Remove it or change the invariant.`;
  const fails = patternScan(st, id, inv, reason);
  return fails.length ? fails : [result(id, "PASS", "No file in scope matches the banned pattern.")];
}

function forbiddenRule(st, f) {
  const id = `forbidden.${f.id}`;
  const rule = f.rule.trim().replace(/[.\s]+$/, "");
  const reason = `This text breaks forbidden rule ${f.id} (${rule}). Remove it or change the rule.`;
  const fails = patternScan(st, id, f, reason);
  return fails.length ? fails : [result(id, "PASS", "No file in scope matches the forbidden pattern.")];
}

/** The repo a command runs in: the named one, else the profile's own repo, else the first. */
function commandRepo(ws, name) {
  if (isStr(name)) return { id: name, repo: ws.repos.find((r) => r.id === name) ?? null };
  const own = ws.repos.find((r) => pathKey(r.root) === pathKey(ws.profileRepoRoot)) ?? ws.repos[0] ?? null;
  return { id: own?.id ?? null, repo: own };
}

function lastLine(text) {
  const lines = String(text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1] : "";
}

function runCommand(ws, inv) {
  const id = `invariant.${inv.id}`;
  const { id: repoId, repo } = commandRepo(ws, inv.repo);
  if (!repo || !repo.exists) {
    return [result(id, "UNVERIFIED", "target missing", { repo: repoId, evidence: redact(inv.command) })];
  }
  const r = spawnSync(inv.command, { cwd: repo.root, shell: true, timeout: COMMAND_TIMEOUT_MS, encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  if (!r.error && r.status === 0) return [result(id, "PASS", "The command exits 0.", { repo: repo.id })];
  return [result(id, "FAIL", commandFailureReason(r), { repo: repo.id })];
}

/**
 * FAIL reason from a spawnSync result: the last non-empty stderr line (else stdout), redacted and
 * clipped; a timeout says so first.
 */
export function commandFailureReason(r) {
  const out = lastLine(r.stderr) || lastLine(r.stdout);
  let reason;
  if (r.error?.code === "ETIMEDOUT") {
    reason = `The command timed out after ${COMMAND_TIMEOUT_MINUTES} minutes${out ? `: ${out}` : "."}`;
  } else if (out) {
    reason = out;
  } else {
    reason = r.error ? `The command could not run (${r.error.code ?? r.error.message}).` : `The command exits ${r.status ?? r.signal}.`;
  }
  return clip(redact(reason), MAX_REASON);
}

// ---------------------------------------------------------------- entry

/** Rule indexes with problems, first problem each: Map "invariants[0]" -> problem. */
function problemsByRule(problems) {
  const out = new Map();
  for (const problem of problems) {
    const m = /^((?:invariants|forbidden)\[\d+\])/.exec(problem);
    const key = m ? m[1] : problem;
    if (!out.has(key)) out.set(key, problem);
  }
  return out;
}

/**
 * Checks the invariants and forbidden entries against the working tree of every profiled repo
 * that exists. Review invariants are not emitted. A rule that cannot be applied gives one
 * profile.missing-key result and the other rules still run.
 * @param {Workspace} ws
 * @param {{ invariants: object[], forbidden: object[] }} rules
 * @returns {import("./lib/profile.mjs").Result[]}
 */
export function runInvariants(ws, rules) {
  const invariants = rules?.invariants ?? [];
  const forbidden = rules?.forbidden ?? [];
  const { blocking, advisory } = validateRules({ invariants, forbidden, repos: ws.profile?.repos });
  const problems = problemsByRule(blocking);
  const results = [];
  for (const problem of problems.values()) {
    results.push(result("profile.missing-key", "UNVERIFIED", `The rule is not checked because ${problem}; fix it in the profile.`));
  }
  // Advisory: the rule still runs (section 9.1).
  for (const problem of advisory) {
    // A rule already reported as not checked gets no second note.
    const rule = /^((?:invariants|forbidden)\[\d+\])/.exec(problem)?.[1];
    if (rule && problems.has(rule)) continue;
    results.push(result("profile.missing-key", "UNVERIFIED", `The rule is checked, but ${problem}; add it to the profile.`));
  }
  const st = scanState(ws);

  const noTs = st.repos.filter((r) => !st.tsAvailable.get(r.id)).map((r) => r.id);
  if (noTs.length) {
    results.push(result("runner.no-typescript", "UNVERIFIED",
      `TypeScript is not installed in ${noTs.join(", ")}, so imports there are resolved by a text parser; install it to resolve them exactly.`));
  }

  if (Array.isArray(invariants)) {
    invariants.forEach((inv, i) => {
      if (problems.has(`invariants[${i}]`)) return;
      switch (inv.kind) {
        case "import-ban": results.push(...importBan(ws, st, inv)); break;
        case "call-ban": results.push(...callBan(ws, st, inv)); break;
        case "pattern-ban": results.push(...patternBan(st, inv)); break;
        case "command": results.push(...runCommand(ws, inv)); break;
        case "call-budget":
          results.push(...(inv.command === null
            ? [result(`invariant.${inv.id}`, "UNVERIFIED", "needs review")]
            : runCommand(ws, inv)));
          break;
        default: break; // review: judged by the reviewer, not in static runs
      }
    });
  }
  if (Array.isArray(forbidden)) {
    forbidden.forEach((f, i) => {
      if (!problems.has(`forbidden[${i}]`)) results.push(...forbiddenRule(st, f));
    });
  }
  return results;
}
