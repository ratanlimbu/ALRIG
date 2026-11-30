#!/usr/bin/env node
// Deterministic detection for /webrig:scan (design section 9.3, steps 1, 2, 4, 6, 7 and 8).
// Prints a proposed profile, the evidence for each value (keyed by JSON pointer) and the keys a
// person must answer. A secret file is listed by name only; its content is never read.
// Usage: node detect.mjs [dir]. Node 22+, no dependencies.
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isSecretPath, redact } from "./lib/secrets.mjs";
import { matchAny, toPosix, defaultCaseInsensitive } from "./lib/glob.mjs";
import { listRepoFiles, readText, isSourceFile } from "./lib/files.mjs";
import { SUPPORTED_SCHEMA } from "./lib/profile.mjs";

const TIER_ORDER = ["spa", "contract", "domain", "api", "worker"];
const WORKER_PACKAGES = ["bullmq", "bull", "node-cron", "cron", "agenda", "@azure/service-bus", "amqplib", "kafkajs"];
const PARTNER_PACKAGES = ["jsforce", "@hubspot/api-client", "@shopify/shopify-api", "stripe"];
const BUNDLERS = ["vite", "webpack"];
const SCRIPT_NAMES = ["typecheck", "lint", "test", "check", "build", "verify"];
const LOCKFILES = [
  ["package-lock.json", "npm audit --omit=dev"],
  ["pnpm-lock.yaml", "pnpm audit --prod"],
  ["yarn.lock", "yarn npm audit --environment production"],
];
const EXTRA_SECRET_GLOBS = ["*.PublishSettings", "*.pfx", "*.pem"];
const ARCHITECTURE_NAME = /architecture|decisions?|\badr\b/i;
const ADR_DIR_NAMES = new Set(["adr", "adrs", "decisions"]);
const ADR_FILE = /^\d{4}-.*\.md$/i;
const DOC_FILE = /\.(md|html)$/i;
const BC_STANDARD_CALL = /\/api\/v2\.0\//;
const OPENAPI_FILE = /(^|\.)(openapi|swagger)\.(json|ya?ml)$/i;
const REGISTER_PREFIXES = [
  ["D", /^D(\d+)$/], ["ADR-", /^ADR-(\d+)$/], ["R", /^R(\d+)$/], ["N", /^N(\d+)$/], ["P", /^P(\d+)$/],
];
const SECRET_WALK_DEPTH = 8;

const MISSING_WHY = {
  "specs.dir": "A written spec needs a directory, and a change in the sign-off scope stops before implementation without one.",
  "signoff.owners": "A change in the sign-off scope needs a named person to sign it off.",
  invariants: "State each rule with a source id, or none.",
  "contract.style": "The contract check reads routes in this style; without it, its route parts are unverified.",
  "identity.keyedCalls": "The isolation check reads cache and shared-state keys only in the calls listed here.",
  "observability.personalDataFields": "Logs and telemetry are checked for these personal data fields.",
};

// ------------------------------------------------------------------ reading

/** File text, or null when the file is missing, too large, or a secret file (never read). */
function readSafe(abs) {
  if (isSecretPath(abs)) return null;
  return readText(abs);
}

/** Parse JSON, allowing the comments and trailing commas tsconfig and workspace files carry. */
function parseJsonc(text) {
  if (text === null) return null;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try { return JSON.parse(src); } catch { /* try the lenient form */ }
  let bare = "";
  for (let i = 0, inString = false; i < src.length; i++) {
    const c = src[i];
    if (inString) {
      bare += c;
      if (c === "\\") bare += src[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      bare += c;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      bare += "\n";
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 1;
    } else {
      bare += c;
    }
  }
  let out = "";
  for (let i = 0, inString = false; i < bare.length; i++) {
    const c = bare[i];
    if (inString) {
      out += c;
      if (c === "\\") out += bare[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    if (c === ",") {
      let j = i + 1;
      while (j < bare.length && /\s/.test(bare[j])) j++;
      if (bare[j] === "}" || bare[j] === "]") continue;
    }
    out += c;
  }
  try { return JSON.parse(out); } catch { return null; }
}

const readJson = (abs) => parseJsonc(readSafe(abs));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const segments = (rel) => rel.split("/");
const base = (rel) => { const s = segments(rel); return s[s.length - 1]; };
const parentOf = (rel) => { const i = rel.lastIndexOf("/"); return i < 0 ? "" : rel.slice(0, i); };
const inNodeModules = (rel) => segments(rel).includes("node_modules");

function realDir(p) {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function samePath(a, b) {
  return defaultCaseInsensitive() ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** True when `outer` is `inner` or one of its ancestors. */
function containsPath(outer, inner) {
  const rel = relative(outer, inner);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Dependencies from every dependency field; `dependencies` wins on a clash. */
function depsOf(pkg) {
  const out = {};
  for (const field of ["peerDependencies", "optionalDependencies", "devDependencies", "dependencies"]) {
    if (isObj(pkg?.[field])) Object.assign(out, pkg[field]);
  }
  return out;
}

// ------------------------------------------------------------------ one repo

/** Workspace package globs from package.json `workspaces` or pnpm-workspace.yaml, or null. */
function workspaceGlobs(root, rootPkg, files) {
  const ws = rootPkg?.workspaces;
  const list = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : null;
  if (list) return { globs: list.filter((g) => typeof g === "string"), source: "package.json workspaces" };
  if (!files.includes("pnpm-workspace.yaml")) return null;
  const text = readSafe(join(root, "pnpm-workspace.yaml"));
  if (text === null) return null;
  const globs = [];
  let inPackages = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages:\s*$/.test(line)) { inPackages = true; continue; }
    if (!inPackages) continue;
    const item = /^\s+-\s*(['"]?)(.+?)\1\s*$/.exec(line);
    if (item) globs.push(item[2]);
    else if (/^\S/.test(line)) inPackages = false;
  }
  return globs.length ? { globs, source: "pnpm-workspace.yaml packages" } : null;
}

const cleanGlob = (g) => g.replace(/^\.\//, "").replace(/\/+$/, "");

/** The shallowest directory named contract or contracts, or null. */
function contractDir(files) {
  let best = null;
  for (const f of files) {
    if (inNodeModules(f)) continue;
    const segs = segments(f);
    for (let k = 0; k < segs.length - 1; k++) {
      if (!/^contracts?$/i.test(segs[k])) continue;
      const dir = segs.slice(0, k + 1).join("/");
      if (!best || k + 1 < best.depth || (k + 1 === best.depth && dir < best.dir)) best = { dir, depth: k + 1 };
      break;
    }
  }
  return best ? best.dir : null;
}

/** Packages, tiers and tier paths of a non-AL repo. */
function analyseRepo(repo) {
  const files = repo.files;
  const rootPkg = files.includes("package.json") ? readJson(join(repo.abs, "package.json")) : null;
  const workspaces = workspaceGlobs(repo.abs, rootPkg, files);
  const packages = [];
  if (isObj(rootPkg)) packages.push({ dir: "", rel: "package.json", pkg: rootPkg });
  if (workspaces) {
    const globs = workspaces.globs.filter((g) => !g.startsWith("!")).map(cleanGlob);
    const dirs = files
      .filter((f) => base(f) === "package.json" && f !== "package.json" && !inNodeModules(f))
      .map(parentOf)
      .filter((d) => matchAny(globs, d))
      .sort();
    for (const dir of dirs) {
      const pkg = readJson(join(repo.abs, ...segments(dir), "package.json"));
      if (isObj(pkg)) packages.push({ dir, rel: `${dir}/package.json`, pkg });
    }
  }
  const tiers = new Map();
  const addTier = (tier, dir, why) => { if (!tiers.has(tier)) tiers.set(tier, { dir, why }); };
  for (const p of packages) {
    const deps = depsOf(p.pkg);
    if ("react" in deps) addTier("spa", p.dir, `react in ${p.rel}`);
    if ("express" in deps) addTier("api", p.dir, `express in ${p.rel}`);
    const worker = WORKER_PACKAGES.find((n) => n in deps);
    if (worker) addTier("worker", p.dir, `${worker} in ${p.rel}`);
  }
  const contract = contractDir(files);
  if (contract) addTier("contract", contract, `directory ${contract}`);
  const order = TIER_ORDER.filter((t) => tiers.has(t));
  let tierPaths = null;
  if (workspaces) {
    tierPaths = {};
    for (const t of order) if (tiers.get(t).dir) tierPaths[t] = tiers.get(t).dir;
  }
  return { rootPkg, workspaces, packages, tiers, order, tierPaths, contract };
}

// ------------------------------------------------------------------ siblings

/** The git repo holding `target`, outside `dir`, or null. */
function enclosingRepo(target, dir) {
  let p = resolve(target);
  for (;;) {
    if (containsPath(p, dir)) return null;
    if (existsSync(join(p, ".git"))) return realDir(p);
    const up = dirname(p);
    if (up === p) return null;
    p = up;
  }
}

/** Paths the profile repo points at: tsconfig paths and references, editor workspace folders, file: dependencies. */
function referencedPaths(dir, files, packages) {
  const refs = [];
  const tsconfigs = files.filter((f) => /^tsconfig(\..+)?\.json$/i.test(base(f)) && !inNodeModules(f));
  for (const rel of tsconfigs) {
    const ts = readJson(join(dir, ...segments(rel)));
    if (!isObj(ts)) continue;
    const tsDir = join(dir, ...segments(parentOf(rel)));
    const opts = isObj(ts.compilerOptions) ? ts.compilerOptions : {};
    const baseUrl = typeof opts.baseUrl === "string" ? resolve(tsDir, opts.baseUrl) : tsDir;
    if (isObj(opts.paths)) {
      for (const targets of Object.values(opts.paths)) {
        for (const t of Array.isArray(targets) ? targets : []) {
          if (typeof t !== "string") continue;
          const literal = t.split("*")[0];
          refs.push({ abs: resolve(baseUrl, literal || "."), why: `${rel} paths: ${t}` });
        }
      }
    }
    for (const r of Array.isArray(ts.references) ? ts.references : []) {
      if (typeof r?.path === "string") refs.push({ abs: resolve(tsDir, r.path), why: `${rel} references: ${r.path}` });
    }
  }
  const workspaceFiles = files.filter((f) => f.endsWith(".code-workspace") && !inNodeModules(f))
    .map((rel) => ({ abs: join(dir, ...segments(rel)), rel }));
  try {
    for (const e of readdirSync(dirname(dir), { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith(".code-workspace")) workspaceFiles.push({ abs: join(dirname(dir), e.name), rel: `../${e.name}` });
    }
  } catch { /* no readable parent */ }
  workspaceFiles.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const { abs, rel } of workspaceFiles) {
    const ws = readJson(abs);
    for (const folder of Array.isArray(ws?.folders) ? ws.folders : []) {
      if (typeof folder?.path === "string") refs.push({ abs: resolve(dirname(abs), folder.path), why: `${rel} folder ${folder.path}` });
    }
  }
  for (const p of packages) {
    for (const [name, spec] of Object.entries(depsOf(p.pkg)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
      refs.push({ abs: resolve(join(dir, ...segments(p.dir)), spec.slice(5)), why: `${p.rel} dependency ${name}: ${spec}` });
    }
  }
  return refs;
}

/** Directories beside `dir` holding an app.json with idRanges. */
function alSiblings(dir) {
  const parent = dirname(dir);
  let entries;
  try { entries = readdirSync(parent, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const abs = join(parent, e.name);
    if (samePath(abs, dir)) continue;
    const appJson = join(abs, "app.json");
    if (!existsSync(appJson)) continue;
    const app = readJson(appJson);
    if (isObj(app) && Array.isArray(app.idRanges)) out.push(realDir(abs));
  }
  return out;
}

// ------------------------------------------------------------------ architecture

function stripHtml(s) {
  return s.replace(/<[^>]*>/g, " ")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
}

/** Headings and table rows' first cells, in document order (design section 5.4). */
function entriesOf(text, isHtml) {
  const headings = [];
  const cells = [];
  if (isHtml) {
    for (const m of text.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)) headings.push(stripHtml(m[2]));
    for (const m of text.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
      const cell = /<t[dh]\b[^>]*>([\s\S]*?)(<\/t[dh]\s*>|<t[dh]\b|$)/i.exec(m[1]);
      if (cell) cells.push(stripHtml(cell[1]));
    }
    return { headings, cells };
  }
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s{0,3}(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) { headings.push(h[1]); continue; }
    const row = /^\s*\|(.*)$/.exec(line);
    if (row && !/^[\s|:-]+$/.test(row[1])) cells.push(row[1].split("|")[0].trim());
  }
  return { headings, cells };
}

const firstToken = (s) => (s.trim().split(/\s+/)[0] ?? "").replace(/^[*_`]+|[*_`]+$/g, "").replace(/[:.]+$/, "");

function registerIds(text, isHtml) {
  const { headings, cells } = entriesOf(text, isHtml);
  const ids = [];
  for (const entry of [...headings, ...cells]) {
    const token = firstToken(entry);
    if (REGISTER_PREFIXES.some(([, re]) => re.test(token))) ids.push(token);
  }
  return ids;
}

function sortIds(ids) {
  const rank = (id) => {
    const i = REGISTER_PREFIXES.findIndex(([, re]) => re.test(id));
    return [i, Number(REGISTER_PREFIXES[i][1].exec(id)[1])];
  };
  return [...ids].sort((a, b) => { const [pa, na] = rank(a); const [pb, nb] = rank(b); return pa - pb || na - nb; });
}

/** Proposed register patterns from ids seen, with each register's ids. */
function registersFrom(ids) {
  const byPrefix = new Map(REGISTER_PREFIXES.map(([p]) => [p, new Set()]));
  for (const id of ids) {
    const hit = REGISTER_PREFIXES.find(([, re]) => re.test(id));
    if (hit) byPrefix.get(hit[0]).add(id);
  }
  const found = (p) => byPrefix.get(p).size >= 3;
  const idsOf = (...ps) => sortIds(ps.filter(found).flatMap((p) => [...byPrefix.get(p)]));
  const patterns = {};
  const evidence = {};
  const decisions = [found("D") && "D\\d+", found("ADR-") && "ADR-\\d+"].filter(Boolean);
  if (decisions.length) {
    patterns.decisions = decisions.length === 1 ? `^${decisions[0]}$` : `^(${decisions.join("|")})$`;
    evidence.decisions = idsOf("D", "ADR-");
  }
  const risks = ["R", "N"].filter(found);
  if (risks.length) {
    patterns.risks = risks.length === 1 ? `^${risks[0]}\\d+$` : `^(${risks.join("|")})\\d+$`;
    evidence.risks = idsOf("R", "N");
  }
  if (found("P")) {
    patterns.provisional = "^P\\d+$";
    evidence.provisional = idsOf("P");
  }
  return { patterns, evidence };
}

function firstHeading(text, isHtml) {
  return entriesOf(text, isHtml).headings[0] ?? null;
}

/** Architecture sources, the ADR directory and register patterns across the profiled repos. */
function architectureOf(repos) {
  const adrDirs = [];
  for (const repo of repos) {
    const dirs = new Map();
    for (const f of repo.files) {
      if (inNodeModules(f) || !ADR_FILE.test(base(f))) continue;
      const parent = parentOf(f);
      if (ADR_DIR_NAMES.has(base(parent).toLowerCase())) dirs.set(parent, (dirs.get(parent) ?? 0) + 1);
    }
    for (const [dir, count] of [...dirs].sort(([a], [b]) => (a < b ? -1 : 1))) adrDirs.push({ repo, dir, count });
  }
  const inAdrDir = (repo, f) => adrDirs.some((a) => a.repo === repo && f.startsWith(`${a.dir}/`));
  const sources = [];
  const adrIds = [];
  const sourceIds = [];
  const decisionFiles = [];
  for (const repo of repos) {
    for (const f of repo.files) {
      if (inNodeModules(f) || !DOC_FILE.test(f)) continue;
      const isHtml = /\.html$/i.test(f);
      const adr = inAdrDir(repo, f);
      const byName = ARCHITECTURE_NAME.test(base(f));
      const text = readSafe(join(repo.abs, ...segments(f)));
      if (adr) {
        if (text !== null) adrIds.push(...registerIds(text, isHtml));
        continue;
      }
      let why = null;
      if (byName) why = "File name mentions architecture, decisions or ADR";
      else if (text !== null && ARCHITECTURE_NAME.test(firstHeading(text, isHtml) ?? "")) {
        why = "First heading mentions architecture, decisions or ADR";
      }
      if (!why) continue;
      const path = `${repo.id}:${f}`;
      sources.push({ path, why });
      if (text !== null) {
        const ids = registerIds(text, isHtml);
        sourceIds.push(...ids);
        if (ids.some((id) => /^(D|ADR-)\d+$/.test(id))) decisionFiles.push(path);
      }
    }
  }
  const all = registersFrom([...sourceIds, ...adrIds]);
  const fromSources = registersFrom(sourceIds);
  const adrDir = adrDirs[0] ?? null;
  return {
    sources,
    adrDir: adrDir ? { path: `${adrDir.repo.id}:${adrDir.dir}`, dir: adrDir.dir, count: adrDir.count } : null,
    registers: all,
    decisionRegisterIn: fromSources.patterns.decisions ? decisionFiles : [],
  };
}

// ------------------------------------------------------------------ secrets

/** Secret-file names (extended set) outside every repo under `root`. Names only. */
function secretFilesOutsideRepos(root) {
  const out = [];
  const walk = (abs, rel, depth) => {
    if (depth > SECRET_WALK_DEPTH || existsSync(join(abs, ".git"))) return;
    let entries;
    try { entries = readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".git") walk(join(abs, e.name), childRel, depth + 1);
      } else if (e.isFile() && matchAny(EXTRA_SECRET_GLOBS, e.name, { caseInsensitive: true })) {
        out.push(childRel);
      }
    }
  };
  walk(root, "", 0);
  return out.sort();
}

// ------------------------------------------------------------------ detect

/**
 * Propose a profile for the repo at `dir`.
 * @param {string} dir
 * @returns {{ proposal: object, evidence: Record<string,string>, missing: { key: string, recommended: unknown, why: string }[] }}
 */
export function detect(dir) {
  const root = realDir(resolve(dir));
  const ev = {};

  // Layout: the profile repo, then siblings it references and AL apps beside it.
  const profileRepo = { abs: root, rel: ".", al: false, why: "The directory scanned" };
  profileRepo.files = listRepoFiles(root);
  profileRepo.info = analyseRepo(profileRepo);
  const siblings = new Map();
  for (const abs of alSiblings(root)) siblings.set(abs, { abs, al: true, why: "AL app; role to confirm" });
  for (const ref of referencedPaths(root, profileRepo.files, profileRepo.info.packages)) {
    const abs = enclosingRepo(ref.abs, root);
    if (!abs || [...siblings.keys()].some((k) => samePath(k, abs))) continue;
    siblings.set(abs, { abs, al: false, why: ref.why });
  }
  const sibs = [...siblings.values()]
    .map((s) => ({ ...s, rel: toPosix(relative(root, s.abs)) }))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const s of sibs) {
    s.files = listRepoFiles(s.abs);
    s.info = s.al ? null : analyseRepo(s);
  }
  const repos = [profileRepo, ...sibs];
  const codeRepos = repos.filter((r) => !r.al);

  // Repo ids by role.
  const used = new Set();
  let bcApps = 0;
  for (const r of repos) {
    let id;
    if (r.al) id = `bc-app-${++bcApps}`;
    else if (r.info.workspaces && codeRepos.length === 1) id = "app";
    else if (r.info.tiers.has("api")) id = "api";
    else if (r.info.tiers.has("spa")) id = "web";
    else id = "app";
    let unique = id;
    for (let n = 2; used.has(unique); n++) unique = `${id}-${n}`;
    used.add(unique);
    r.id = unique;
  }

  const repoEntries = repos.map((r, i) => {
    ev[`/repos/${i}`] = r.why;
    if (r.al) return { id: r.id, path: r.rel, tiers: [], readOnly: true };
    const entry = { id: r.id, path: r.rel, tiers: r.info.order };
    if (r.info.order.length) ev[`/repos/${i}/tiers`] = r.info.order.map((t) => r.info.tiers.get(t).why).join("; ");
    if (r.info.tierPaths) {
      entry.tierPaths = r.info.tierPaths;
      ev[`/repos/${i}/tierPaths`] = `${r.info.workspaces.source}: ${r.info.workspaces.globs.join(", ")}`;
    }
    return entry;
  });
  const workspaceRoot = sibs.length ? ".." : ".";
  ev["/workspaceRoot"] = sibs.length ? `Sibling repos: ${sibs.map((s) => s.rel).join(", ")}` : "No sibling repos";
  const tiers = new Set(codeRepos.flatMap((r) => r.info.order));
  const alCount = sibs.filter((s) => s.al).length;

  // Stack, partners.
  const stack = {};
  for (const r of codeRepos) {
    for (const p of r.info.packages) {
      const deps = depsOf(p.pkg);
      if (!stack.spa && "react" in deps) {
        const rootDeps = depsOf(r.info.rootPkg);
        const local = BUNDLERS.find((b) => b in deps);
        const bundler = local ?? BUNDLERS.find((b) => b in rootDeps) ?? null;
        stack.spa = { framework: "react", version: String(deps.react), bundler };
        ev["/stack/spa"] = `react ${deps.react} in ${r.id}:${p.rel}` +
          (bundler ? `; ${bundler} in ${r.id}:${local ? p.rel : "package.json"}` : "");
      }
      if (!stack.api && "express" in deps) {
        stack.api = { runtime: "node", framework: "express", version: String(deps.express) };
        ev["/stack/api"] = `express ${deps.express} in ${r.id}:${p.rel}`;
      }
    }
  }
  const orderedStack = {};
  if (stack.spa) orderedStack.spa = stack.spa;
  if (stack.api) orderedStack.api = stack.api;

  const partnerWhy = new Map();
  for (const r of codeRepos) {
    for (const p of r.info.packages) {
      const deps = depsOf(p.pkg);
      for (const name of PARTNER_PACKAGES) {
        if (name in deps && !partnerWhy.has(name)) partnerWhy.set(name, `${name} in ${r.id}:${p.rel}`);
      }
    }
  }
  const partners = [...partnerWhy.keys()].sort().map((id, i) => {
    ev[`/partners/${i}`] = partnerWhy.get(id);
    return { id, name: null, surface: { source: "none", path: null } };
  });

  // Source text: BC standard API calls, route declarations; OpenAPI files by name.
  let bcCall = null;
  let routeCalls = false;
  let openapi = false;
  for (const r of codeRepos) {
    for (const f of r.files) {
      if (inNodeModules(f)) continue;
      if (OPENAPI_FILE.test(base(f))) openapi = true;
      if (!isSourceFile(f) || (bcCall && routeCalls)) continue;
      const text = readSafe(join(r.abs, ...segments(f)));
      if (text === null) continue;
      if (!bcCall && BC_STANDARD_CALL.test(text)) bcCall = `${r.id}:${f}`;
      if (!routeCalls && text.includes("defineRoute(")) routeCalls = true;
    }
  }
  let bc = null;
  if (bcCall && alCount === 0) {
    bc = { apps: [{ repo: null, role: "bc-standard", apiGroups: ["v2.0"], surface: { source: "none" } }] };
    ev["/bc/apps/0"] = `/api/v2.0/ in ${bcCall} and no AL sibling`;
  }

  // Contract.
  let contract = null;
  const contractRepo = codeRepos.find((r) => r.info.contract);
  if (contractRepo) {
    contract = { path: `${contractRepo.id}:${contractRepo.info.contract}`, style: null };
    ev["/contract/path"] = `Directory named ${base(contractRepo.info.contract)}`;
  }

  // Architecture.
  const arch = architectureOf(repos);
  arch.sources.forEach((s, i) => { ev[`/architecture/sources/${i}`] = s.why; });
  if (arch.adrDir) {
    const n = arch.adrDir.count;
    ev["/architecture/adrDir"] = `Directory named ${base(arch.adrDir.dir)} holding ${n} ${n === 1 ? "file" : "files"} named NNNN-*.md`;
  }
  for (const [k, ids] of Object.entries(arch.registers.evidence)) ev[`/architecture/registers/${k}`] = ids.join(", ");

  // Shape and level.
  let shape;
  if (alCount >= 2) { shape = "platform"; ev["/shape"] = "control-plane present: confirm"; }
  else if (tiers.has("spa") && tiers.has("api")) { shape = "spa-api"; ev["/shape"] = "Tiers spa and api"; }
  else if (tiers.has("spa")) { shape = "spa-direct"; ev["/shape"] = "Tier spa with no api"; }
  else if (tiers.has("worker")) { shape = "integration"; ev["/shape"] = "Tier worker with no spa"; }
  else { shape = "custom"; ev["/shape"] = `No shape rule matched; tiers: ${[...tiers].join(", ") || "none"}`; }

  const productWhy = [];
  if (repos.length >= 2) productWhy.push(`${repos.length} repos`);
  if (arch.adrDir) productWhy.push(`ADR directory ${arch.adrDir.path}`);
  if (tiers.has("worker")) productWhy.push("Tier worker");
  if (arch.sources.length) productWhy.push(`Architecture source ${arch.sources.map((s) => s.path).join(", ")}`);
  let level;
  if (arch.decisionRegisterIn.length) { level = "platform"; ev["/level"] = `Decision register in ${arch.decisionRegisterIn.join(", ")}`; }
  else if (productWhy.length) { level = "product"; ev["/level"] = productWhy.join("; "); }
  else { level = "app"; ev["/level"] = "One repo with no architecture source"; }

  // Infra settings source.
  let settingsSource = null;
  const findFile = (test) => {
    for (const r of codeRepos) {
      const f = r.files.find((x) => !inNodeModules(x) && test(x));
      if (f) return `${r.id}:${f}`;
    }
    return null;
  };
  const iac = findFile((f) => /\.(bicep|tf)$/i.test(f));
  const envExample = iac ? null : findFile((f) => base(f) === ".env.example");
  if (iac) { settingsSource = "iac"; ev["/infra/settingsSource"] = iac; }
  else if (envExample) { settingsSource = "env-example"; ev["/infra/settingsSource"] = envExample; }
  else ev["/infra/settingsSource"] = "No *.bicep, *.tf or .env.example found";

  // Secret files outside every repo, by name.
  const secretFiles = secretFilesOutsideRepos(workspaceRoot === "." ? root : dirname(root));
  secretFiles.forEach((_, i) => { ev[`/secrets/files/${i}`] = "Outside every repo; name only, not read"; });

  // Commands.
  const commands = {};
  for (const r of [...codeRepos].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (!isObj(r.info.rootPkg)) continue;
    const scripts = isObj(r.info.rootPkg.scripts) ? r.info.rootPkg.scripts : {};
    const names = SCRIPT_NAMES.filter((n) => typeof scripts[n] === "string");
    const cmds = {};
    for (const n of names) cmds[n] = `npm run ${n}`;
    const lock = LOCKFILES.find(([file]) => existsSync(join(r.abs, file)));
    cmds.audit = lock ? lock[1] : LOCKFILES[0][1];
    commands[r.id] = cmds;
    const listed = names.length ? `package.json scripts ${[...names].sort().join(", ")}` : "No typecheck, lint, test, check, build or verify script";
    ev[`/commands/${r.id}`] = `${listed}; ${lock ? `lockfile ${lock[0]}` : "no lockfile, npm assumed"}`;
  }

  const proposal = {
    schemaVersion: SUPPORTED_SCHEMA,
    shape,
    level,
    workspaceRoot,
    repos: repoEntries,
    stack: orderedStack,
    architecture: {
      sources: arch.sources.map((s) => ({ path: s.path, describes: null })),
      adrDir: arch.adrDir ? arch.adrDir.path : null,
      registers: arch.registers.patterns,
    },
    contract,
    bc,
    partners,
    infra: { settingsSource },
    secrets: { files: secretFiles },
    commands,
  };

  // Keys only a person can answer (none is filled by detection).
  const recommended = {
    "specs.dir": `${profileRepo.id}:docs/specs`,
    "signoff.owners": "your git identity",
    invariants: [],
    "contract.style": routeCalls ? "route-calls" : openapi ? "openapi" : null,
    "identity.keyedCalls": [],
    "observability.personalDataFields": ["email", "name", "phone"],
  };
  const missing = Object.keys(MISSING_WHY).map((key) => ({ key, recommended: recommended[key], why: MISSING_WHY[key] }));

  const evidence = {};
  for (const k of Object.keys(ev).sort()) evidence[k] = redact(ev[k]);
  return { proposal, evidence, missing };
}

// ------------------------------------------------------------------ CLI

function pathKey(p) {
  const r = realDir(p);
  return defaultCaseInsensitive() ? r.toLowerCase() : r;
}

const invoked = process.argv[1] ? pathKey(process.argv[1]) : "";
if (invoked && invoked === pathKey(fileURLToPath(import.meta.url))) {
  const target = resolve(process.argv[2] ?? process.cwd());
  if (!isDir(target)) {
    process.stderr.write(`The directory ${target} does not exist; pass the repository to scan.\n`);
    process.exitCode = 2;
  } else {
    try {
      process.stdout.write(JSON.stringify(detect(target), null, 2) + "\n");
    } catch (e) {
      process.stderr.write(`Detection stopped on an unexpected error (${String(e?.message ?? e).split("\n")[0]}); run it again, and report it if it repeats.\n`);
      process.exitCode = 2;
    }
  }
}
