// S1 contract check: contract routes matched to Express-style handlers (DESIGN.md 6.2 S1, 17).
// Node 22+, no dependencies. Check module of checks/index.mjs; routes come from s1-routes.mjs.
//
// handlersOf(ctx) -> { handlers, unverified }
// - handlers: { key: "GET /orders/:param", method, path, repo, file, line } for each
//   `<app|router>.<get|post|put|patch|delete|all>(<literal path>, …)` call in a file under
//   contract.handlersPath, once per path its router is mounted at. The path joins the prefixes of
//   the nested `use(<prefix>, router)` mounts above it, is normalised, and has the contract's base
//   path stripped (segment by segment, a `:param` base segment matching any one segment; a path
//   outside the base path is kept as is). `all` has method "ALL".
// - Mounts are searched in every source file of the repos holding `api`. A router reference is
//   followed through the file's import bindings (or `require`), the import graph edge with the
//   same specifier, and the target file's export, to a variable created by `Router()`,
//   `express.Router()` or `new Router()`. `app` (or a variable created by `express()`) is the root.
// - unverified: S1.handlers results for what could not be read: a runtime-built path or prefix,
//   a router never mounted, an unreadable handler file, and handlersPath not set.
//
// run(ctx) gives the S1.handlers results: FAIL for a route with no handler (at the route) and for
// a handler with no route (at the handler), UNVERIFIED (sibling not paired) instead when the side
// that would hold the counterpart is an unpaired sibling (ctx.paired), UNVERIFIED (candidate)
// instead when something that could hide the counterpart was not read (a runtime use() prefix, a
// handler path that is not a literal or a partial file in an api repo, for a route; a contract
// entry, call or file that cannot be read, for a handler), and one location-less PASS when
// everything matches and nothing is UNVERIFIED.
//
// runDiff(head, base, { changed, renames }) gives the diff-only parts, all UNVERIFIED (needs spec)
// in v0.2a because no spec exists (runDiff is never called in audit):
// - S1.legacy: one per file under a legacy[].paths ref whose status is not "removed" that the
//   change edits (at its first changed line) or deletes without a rename (line null).
// - S1.breaking: one per route key at the base and not at the head, and for openapi one per
//   removed schema entry, at the base contract file mapped through renames, line null. When the
//   base contract file exists but cannot be read (no route and an UNVERIFIED), its UNVERIFIED is
//   passed through once; when the base has no contract file (the change introduces it) or the
//   head cannot be read, nothing (run() reports the head).
// - S1.expand-contract: each removal again, when the change adds any route key or schema entry.
import { shapesOf } from "../lib/js-shapes.mjs";
import { isSourceFile } from "../lib/files.mjs";
import { redact } from "../lib/secrets.mjs";
import { routesOf, normalisePath, normaliseMethod, unverified, lineText } from "./s1-routes.mjs";
import { literal } from "./common.mjs";

const ID = "S1.handlers";
const TIERS = ["contract", "api"];

export const CHECK = { id: "S1", parts: [
  { id: ID, tiers: TIERS, diffOnly: false },
  { id: "S1.legacy", tiers: TIERS, diffOnly: true },
  { id: "S1.breaking", tiers: TIERS, diffOnly: true },
  { id: "S1.expand-contract", tiers: TIERS, diffOnly: true },
] };

const HANDLER_METHODS = new Set(["get", "post", "put", "patch", "delete", "all"]);
const ROUTER_CALLEES = new Set(["Router", "express.Router"]);
// Re-exports followed before a reference is given up on.
const MAX_HOPS = 16;
// Nested use() mounts followed below an app.
const MAX_MOUNT_DEPTH = 16;

const isStr = (v) => typeof v === "string" && v !== "";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const holdsApi = (repo) => repo.tiers.includes("api") || Object.hasOwn(repo.tierPaths, "api");
const isRequire = (e) => e?.kind === "call" && e.callee.length === 1 && e.callee[0] === "require" && e.args[0]?.kind === "string";

/** A short, stable text for a path argument built at runtime. */
function describe(e) {
  if (e?.kind === "template") return e.quasis.join("${…}");
  if (e?.kind === "ident") return e.path.join(".");
  if (e?.kind === "call") return `${e.callee.join(".")}(…)`;
  return "…";
}

/** Section 6.2 path joined from a mount prefix and a handler path, normalised. */
const joinPath = (prefix, path) => normalisePath(`/${prefix}/${path}`);

/** `path` with the normalised base path removed from its start, segment by segment; else `path`. */
function stripBase(path, base) {
  if (base === "") return path;
  const b = base.split("/");
  const p = path.split("/");
  if (p.length < b.length) return path;
  for (let i = 1; i < b.length; i++) {
    if (b[i] === ":param" ? p[i] === "" : b[i] !== p[i]) return path;
  }
  return "/" + p.slice(b.length).join("/");
}

/** The S1.handlers UNVERIFIED (needs spec) about contract.handlersPath. */
const needsSpec = (what) => unverified(`UNVERIFIED (needs spec): ${redact(what)}`, { match: "contract.handlersPath" });

/**
 * Handlers and why some could not be read, for a base path already normalised.
 * `read` is false when no handler file could be named, so no route can be judged missing.
 */
function findHandlers(ctx, basePath) {
  const st = ctx.st;
  const out = { handlers: [], unverified: [], read: false, doubts: [] };
  const contract = isObj(ctx.ws.profile?.contract) ? ctx.ws.profile.contract : {};
  const hp = typeof contract.handlersPath === "string" ? [contract.handlersPath] : contract.handlersPath;
  if (!Array.isArray(hp) || !hp.some(isStr)) {
    out.unverified.push(needsSpec("contract.handlersPath is not set, so no handler is read; run scan or set it to the globs where the API handlers live."));
    return out;
  }

  // Handler files, by repo id then rel.
  const handlerFiles = new Map();
  // A profiled repo that is not checked out: its handlers are unknown, and its routes are judged by pairing.
  let missingRepo = false;
  for (const entry of hp.filter(isStr)) {
    const ref = st.refFiles(entry);
    if (ref && !ref.repo && ctx.ws.repos.some((r) => r.id === ref.repoId)) {
      missingRepo = true;
      continue;
    }
    if (!ref?.repo) {
      out.unverified.push(needsSpec(`contract.handlersPath entry ${entry} does not name a profiled repo that exists, so its handlers are not read; write it as repoId:glob with a repo id from the profile.`));
      continue;
    }
    if (!handlerFiles.has(ref.repo.id)) handlerFiles.set(ref.repo.id, { repo: ref.repo, rels: new Set() });
    for (const rel of ref.files) if (isSourceFile(rel)) handlerFiles.get(ref.repo.id).rels.add(rel);
  }
  if (![...handlerFiles.values()].some((h) => h.rels.size)) {
    out.read = missingRepo;
    if (missingRepo) return out;
    out.unverified.push(needsSpec("contract.handlersPath names no JS or TS file, so no handler is read; correct contract.handlersPath."));
    return out;
  }
  out.read = true;
  const isHandlerFile = (repo, rel) => handlerFiles.get(repo.id)?.rels.has(rel) === true;

  const graph = st.getGraph();
  /** Per file: its Shapes, lines, and the routers and apps it creates; null when unreadable. */
  const infos = new Map();
  /** Files read whose Shapes stopped early, in read order. */
  const partials = [];
  const infoOf = (repo, rel) => {
    const k = `${repo.id}\u0000${rel}`;
    if (infos.has(k)) return infos.get(k);
    const text = st.readSource(repo, rel);
    let info = null;
    if (text !== null) {
      const shapes = shapesOf(text, st.tsFor(repo));
      const routers = new Map();
      const apps = new Map();
      for (const a of shapes.assigns) {
        if (a.target.length !== 1 || a.value.kind !== "call" || a.value.receiver) continue;
        const callee = a.value.callee.join(".");
        if (ROUTER_CALLEES.has(callee)) routers.set(a.target[0], a.line);
        else if (callee === "express") apps.set(a.target[0], a.line);
      }
      info = { repo, rel, abs: st.absOf(repo, rel), shapes, routers, apps, lines: text.split(/\r\n|\r|\n/) };
      if (shapes.partial) partials.push(info);
    }
    infos.set(k, info);
    return info;
  };

  /** Router or app nodes, by id. */
  const nodes = new Map();
  const node = (info, name, kind, line) => {
    const id = `${info.repo.id}:${info.rel}#${name}`;
    if (!nodes.has(id)) nodes.set(id, { id, kind, name, line, info });
    return nodes.get(id);
  };
  const localNode = (info, name) => {
    if (info.routers.has(name)) return node(info, name, "router", info.routers.get(name));
    if (info.apps.has(name)) return node(info, name, "app", info.apps.get(name));
    return null;
  };

  /** The node an export of the file an import names resolves to, else null. */
  const viaImport = (info, specifier, name, hops) => {
    if (hops > MAX_HOPS) return null;
    const edge = (graph.get(info.abs) ?? []).find((e) => e.specifier === specifier && e.target.kind === "file");
    const at = edge ? st.where.get(edge.target.path) : null;
    const target = at ? infoOf(at.repo, at.rel) : null;
    if (!target) return null;
    // `require(x)` and `import * as x` read the whole module: its default (module.exports).
    const value = target.shapes.exports.get(name === "*" ? "default" : name);
    if (!value) return null;
    if (value.kind === "call" && !isRequire(value)) {
      const assign = target.shapes.assigns.find((a) => a.value === value && a.target.length === 1);
      return assign ? localNode(target, assign.target[0]) : null;
    }
    return resolve(target, value, hops + 1);
  };

  /** The router or app node an expression names, followed through imports; else null. */
  const resolve = (info, e, hops = 0) => {
    if (isRequire(e)) return viaImport(info, e.args[0].value, "*", hops);
    if (e?.kind !== "ident" || e.path.length > 2) return null;
    const [name, member] = e.path;
    if (member === undefined) {
      const local = localNode(info, name);
      if (local) return local;
    }
    const binding = info.shapes.bindings.find((b) => b.local === name);
    if (binding) {
      if (member === undefined) return viaImport(info, binding.specifier, binding.imported, hops);
      return binding.imported === "*" ? viaImport(info, binding.specifier, member, hops) : null;
    }
    // A local `const orders = require("./orders")`.
    const assign = info.shapes.assigns.find((a) => a.target.length === 1 && a.target[0] === name && isRequire(a.value));
    if (assign) return viaImport(info, assign.value.args[0].value, member ?? "*", hops);
    // `app` passed in or declared elsewhere: the application itself.
    return member === undefined && name === "app" ? node(info, name, "app", null) : null;
  };

  // Files to search: every source file of the repos holding `api`, plus the handler files.
  const scan = [];
  for (const repo of st.repos.filter(holdsApi)) for (const rel of st.filesOf(repo)) if (isSourceFile(rel)) scan.push([repo, rel]);
  for (const { repo, rels } of handlerFiles.values()) {
    for (const rel of rels) if (!holdsApi(repo)) scan.push([repo, rel]);
  }

  const mounts = [];
  const sites = [];
  /** Why a missing handler may only be hidden: runtime prefixes and partial files, with their repo. */
  const doubts = [];

  /**
   * What the first argument of a `use()` call is (Express: an optional path, then middleware):
   * - "literal": a string, or a template with no substitution: the prefix;
   * - "runtime": a path built at runtime: a template with substitutions, an array, a regex, an
   *   identifier declared in the file with a string or template value, or an expression whose
   *   source starts with a quote or backtick (`"/api" + v`);
   * - "pathless": anything else (a router, a middleware call such as cors(), an imported or
   *   parameter identifier such as auth, a function expression): no path, prefix "".
   */
  const pathPosition = (info, call) => {
    const a = call.args[0];
    if (literal(a) !== null) return "literal";
    if (a.kind === "template" || a.kind === "array" || a.kind === "regex") return "runtime";
    if (a.kind === "ident" && a.path.length === 1 && resolve(info, a)?.kind !== "router") {
      const local = info.shapes.assigns.find((x) => x.target.length === 1 && x.target[0] === a.path[0]);
      if (local && (local.value.kind === "string" || local.value.kind === "template")) return "runtime";
    }
    // `other` keeps no text: read the source after the first `.use(` on the call's line.
    if (a.kind === "other" && /\.\s*use\s*\(\s*\(*\s*["'`]/.test(info.lines[call.line - 1] ?? "")) return "runtime";
    return "pathless";
  };
  for (const [repo, rel] of scan) {
    const handlerFile = isHandlerFile(repo, rel);
    const info = infoOf(repo, rel);
    const at = { repo: repo.id, file: rel };
    if (!info) {
      if (handlerFile) {
        out.unverified.push(unverified("UNVERIFIED (candidate): this handler file cannot be read, so its handlers are not read; check that it is smaller than 2 MB.",
          { ...at, match: `${repo.id}:${rel}` }));
      }
      continue;
    }
    const receivers = new Map();
    const receiver = (name) => {
      if (!receivers.has(name)) receivers.set(name, resolve(info, { kind: "ident", path: [name] }));
      return receivers.get(name);
    };
    for (const call of info.shapes.calls) {
      if (call.receiver || call.callee.length !== 2 || !call.args.length) continue;
      const [recv, method] = call.callee;
      if (method === "use") {
        const parent = receiver(recv);
        if (!parent) continue;
        const kind = pathPosition(info, call);
        const children = kind === "pathless" ? call.args : call.args.slice(1);
        const mounted = children.map((a) => resolve(info, a)).filter((n) => n?.kind === "router");
        const runtime = kind === "runtime";
        const prefix = kind === "pathless" ? "" : literal(call.args[0]);
        for (const child of mounted) mounts.push({ parent: parent.id, child: child.id, prefix: runtime ? null : prefix });
        if (runtime && mounted.length) {
          out.unverified.push(unverified("UNVERIFIED (candidate): this use() prefix is built at runtime, so the paths of the router it mounts are not known; write the prefix as a string literal.",
            { ...at, line: call.line, evidence: lineText(info.lines, call.line), match: redact(`use(${describe(call.args[0])})`) }));
          doubts.push({ repo: repo.id, text: `the use() prefix at ${rel}:${call.line} is built at runtime`, fix: "write that prefix as a string literal" });
        }
      } else if (HANDLER_METHODS.has(method) && handlerFile && call.args.length >= 2) {
        const owner = receiver(recv);
        if (!owner) continue;
        const raw = literal(call.args[0]);
        const m = normaliseMethod(method);
        if (raw === null) {
          out.unverified.push(unverified(`UNVERIFIED (candidate): the path of this ${method} handler is built at runtime, so it is not matched to a contract route; write the path as a string literal.`,
            { ...at, line: call.line, evidence: lineText(info.lines, call.line), match: redact(`${m} ${describe(call.args[0])}`) }));
          doubts.push({ repo: repo.id, text: `the path of the ${method} handler at ${rel}:${call.line} is built at runtime`, fix: "write that path as a string literal" });
          continue;
        }
        sites.push({ owner, method: m, raw, at: { ...at, line: call.line } });
      }
    }
  }
  for (const info of partials) {
    out.unverified.push(unverified("UNVERIFIED (candidate): reading this file stopped early, so handlers or use() mounts after that point may be missing; reduce the nesting depth of the file.",
      { repo: info.repo.id, file: info.rel, match: `${info.repo.id}:${info.rel}` }));
    doubts.push({ repo: info.repo.id, text: `reading ${info.rel} stopped early`, fix: "reduce the nesting depth of that file" });
  }

  // The prefixes each node is reachable at from an app ("" for an app, null under a runtime
  // prefix): every mount chain from an app that visits no node twice, at most MAX_MOUNT_DEPTH
  // mounts deep, so a mount cycle ends and gives the same prefixes in any source order.
  const reach = new Map();
  const queue = [...nodes.values()].filter((n) => n.kind === "app").map((n) => ({ id: n.id, prefix: "", path: new Set([n.id]) }));
  for (const q of queue) reach.set(q.id, new Set([""]));
  while (queue.length) {
    const { id, prefix, path } = queue.shift();
    if (path.size > MAX_MOUNT_DEPTH) continue;
    for (const m of mounts) {
      if (m.parent !== id || path.has(m.child)) continue;
      const next = prefix === null || m.prefix === null ? null : `${prefix}/${m.prefix}`;
      if (!reach.has(m.child)) reach.set(m.child, new Set());
      reach.get(m.child).add(next);
      queue.push({ id: m.child, prefix: next, path: new Set([...path, m.child]) });
    }
  }
  const prefixesOf = (id) => [...(reach.get(id) ?? [])];

  const unmounted = new Set();
  const seen = new Set();
  for (const s of sites) {
    const prefixes = prefixesOf(s.owner.id);
    if (!prefixes.length) { unmounted.add(s.owner); continue; }
    for (const p of prefixes) {
      if (p === null) continue;
      const path = stripBase(joinPath(p, s.raw), basePath);
      const key = `${s.method} ${path}`;
      const k = `${key}\u0000${s.at.repo}\u0000${s.at.file}\u0000${s.at.line}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.handlers.push({ key, method: s.method, path, repo: s.at.repo, file: s.at.file, line: s.at.line });
    }
  }
  for (const n of unmounted) {
    out.unverified.push(unverified(`UNVERIFIED (router not mounted): router ${n.name} is not mounted with use() on the app, so its handlers are not matched to contract routes; mount it or move it out of contract.handlersPath.`,
      { repo: n.info.repo.id, file: n.info.rel, line: n.line, evidence: lineText(n.info.lines, n.line), match: redact(`router ${n.name}`) }));
  }
  out.doubts = doubts;
  return out;
}

/**
 * @param {{ ws: object, st: object }} ctx
 * @returns {{ handlers: object[], unverified: object[] }}
 */
export function handlersOf(ctx) {
  const { handlers, unverified: u } = findHandlers(ctx, routesOf(ctx).basePath);
  return { handlers, unverified: u };
}

const sameRoute = (route, handler) => route.path === handler.path && (handler.method === "ALL" || handler.method === route.method);

/**
 * S1.handlers results.
 * @param {{ ws: object, st: object, paired: (repoId: string) => boolean }} ctx
 */
export function run(ctx) {
  const st = ctx.st;
  const paired = typeof ctx.paired === "function" ? ctx.paired : () => true;
  const routes = routesOf(ctx);
  const found = findHandlers(ctx, routes.basePath);
  const results = [...routes.unverified, ...found.unverified];

  const linesOf = new Map();
  const evidence = (repoId, file, line) => {
    const k = `${repoId}\u0000${file}`;
    if (!linesOf.has(k)) {
      const repo = st.repos.find((r) => r.id === repoId);
      const text = repo ? st.readSource(repo, file) : null;
      linesOf.set(k, text === null ? [] : text.split(/\r\n|\r|\n/));
    }
    return lineText(linesOf.get(k), line);
  };
  const at = (x) => ({ repo: x.repo, file: x.file, line: x.line, evidence: evidence(x.repo, x.file, x.line), match: redact(x.key) });
  const fail = (reason, x) => ({ id: ID, status: "FAIL", reason: redact(reason), ...at(x) });

  // Every profiled repo holding `api`, checked out or not: one that is not is unpaired (ctx.paired).
  const apiRepos = ctx.ws.repos.filter(holdsApi).map((r) => r.id);
  const contractPath = ctx.ws.profile?.contract?.path;
  const contractRepo = isStr(contractPath) ? st.refFiles(contractPath)?.repoId ?? null : null;
  const exists = (id) => ctx.ws.repos.some((r) => r.id === id && r.exists);
  /** "repo api is not checked out", "repo api is at its default branch tip". */
  const state = (id) => `repo ${id} ${exists(id) ? "is at its default branch tip" : "is not checked out"}`;
  /** What to do for unpaired repos: check out those missing, and pass --ref. */
  const todo = (ids, adds) => {
    const ref = `pass --ref ${ids.length > 1 ? "<repo>" : ids[0]}=<branch> with the branch that adds the ${adds}`;
    return ids.some((id) => !exists(id)) ? `check ${ids.length > 1 ? "the missing repos" : "it"} out or ${ref}` : ref;
  };

  // A runtime prefix or a partial file in a repo holding `api` can hide a handler: such routes are not FAILed.
  const doubts = found.doubts.filter((d) => apiRepos.includes(d.repo));
  if (found.read) {
    for (const route of routes.routes) {
      if (found.handlers.some((h) => sameRoute(route, h))) continue;
      const elsewhere = apiRepos.length > 0 && !apiRepos.includes(route.repo) && apiRepos.every((id) => !paired(id));
      if (elsewhere) {
        results.push(unverified(redact(`UNVERIFIED (sibling not paired): route ${route.key} in the contract has no handler, and ${apiRepos.map(state).join(" and ")}; ${todo(apiRepos, "handler")}.`), at(route)));
      } else if (doubts.length) {
        const d = doubts[0];
        const more = doubts.length > 1 ? ` (and ${doubts.length - 1} more such place${doubts.length > 2 ? "s" : ""})` : "";
        results.push(unverified(redact(`UNVERIFIED (candidate): no handler was found for route ${route.key} in the contract, but ${d.text}${more}, so its handler may be missed; ${d.fix}, or add the handler.`), at(route)));
      } else {
        results.push(fail(`Route ${route.key} in the contract has no handler; add the handler or remove the route.`, route));
      }
    }
  }
  // With no contract route read at all, a handler cannot be judged to lack one.
  const routesRead = routes.routes.length > 0 || routes.unverified.length === 0;
  // A contract entry, call or file that could not be read can hide a route: such handlers are not FAILed.
  const unread = routes.unverified.filter((u) => u.reason.startsWith("UNVERIFIED (candidate)") && u.file !== null);
  if (routesRead) {
    for (const h of found.handlers) {
      if (routes.routes.some((r) => sameRoute(r, h))) continue;
      if (contractRepo !== null && contractRepo !== h.repo && !paired(contractRepo)) {
        results.push(unverified(redact(`UNVERIFIED (sibling not paired): handler ${h.key} has no route in the contract, and the contract's ${state(contractRepo)}; ${todo([contractRepo], "route")}.`), at(h)));
      } else if (unread.length) {
        const u = unread[0];
        const [place, what] = u.line ? [`the contract entry at ${u.file}:${u.line}`, "entry"] : [`the contract file ${u.file}`, "file"];
        const more = unread.length > 1 ? ` (and ${unread.length - 1} more such place${unread.length > 2 ? "s" : ""})` : "";
        results.push(unverified(redact(`UNVERIFIED (candidate): handler ${h.key} has no route in the contract, but ${place} cannot be read${more}, so its route may be missed; make that ${what} readable, or add the route.`), at(h)));
      } else {
        results.push(fail(`Handler ${h.key} has no route in the contract; add the route or remove the handler.`, h));
      }
    }
  }
  if (!results.length) {
    results.push({ id: ID, status: "PASS", reason: "Every contract route has a handler and every handler has a route.",
      repo: null, file: null, line: null, evidence: null, match: "routes and handlers match" });
  }
  return results;
}

// ---------------------------------------------------------------- diff-only parts

/** An UNVERIFIED result of a diff-only part, built on the shared S1 builder. */
const diffResult = (id, reason, at) => ({ ...unverified(redact(reason), at), id });

/** A base path as it is at the head: mapped through the repo's renames, else as is (a deleted file keeps its base path). */
const atHead = (renames, repo, file) => (file === null ? null : renames?.get(repo)?.get(file) ?? file);

/** The first changed line of a file: 1 when it is wholly changed (`null`), null when lines were only deleted. */
const firstChanged = (lines) => (lines === null ? 1 : [...lines].reduce((a, n) => (a === null || n < a ? n : a), null));

/**
 * S1.legacy: one per file under a legacy[].paths ref whose status is not "removed" that the change
 * edits (at its first changed line) or deletes (present at the base, absent at the head and not
 * renamed; line null). Deleting legacy surface edits it.
 */
function legacyResults(head, base, { changed, renames } = {}) {
  const out = [];
  const seen = new Set();
  const push = (entry, repoId, rel, line, evidence) => {
    const k = `${entry.id}\u0000${repoId}\u0000${rel}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push(diffResult("S1.legacy", `UNVERIFIED (needs spec): this change edits legacy surface ${entry.id}; a spec must say the legacy route may change.`,
      { repo: repoId, file: rel, line, evidence, match: redact(`${entry.id} ${rel}`) }));
  };
  const legacy = Array.isArray(head.ws.profile?.legacy) ? head.ws.profile.legacy : [];
  for (const entry of legacy) {
    if (!isObj(entry) || !isStr(entry.id) || entry.status === "removed" || !Array.isArray(entry.paths)) continue;
    for (const path of entry.paths.filter(isStr)) {
      const ref = head.st.refFiles(path);
      const lines = ref?.repo ? changed?.get(ref.repo.id) : undefined;
      for (const rel of lines ? ref.files : []) {
        if (!lines.has(rel)) continue;
        const line = firstChanged(lines.get(rel));
        const text = head.st.readSource(ref.repo, rel);
        push(entry, ref.repo.id, rel, line, lineText(text === null ? [] : text.split(/\r\n|\r|\n/), line));
      }
      // Deleted: in the base tree's file list, not in the head's, and not renamed.
      const was = base?.st.refFiles(path);
      const headRepo = was?.repo ? head.st.repos.find((r) => r.id === was.repo.id) : undefined;
      if (!headRepo) continue;
      const now = new Set(head.st.filesOf(headRepo));
      for (const rel of was.files) {
        if (!now.has(rel) && !renames?.get(headRepo.id)?.has(rel)) push(entry, headRepo.id, rel, null, null);
      }
    }
  }
  return out;
}

/** True when routesOf read no route and says why: the contract of that side cannot be compared. */
const unread = (r) => r.routes.length === 0 && r.unverified.length > 0;

/** The base contract file (repo and file) for schema removals: the file of its first route, else the one file contract.path names. */
function schemaFile(base, routes) {
  if (routes.routes.length) return { repo: routes.routes[0].repo, file: routes.routes[0].file };
  const ref = base.st.refFiles(base.ws.profile?.contract?.path);
  return { repo: ref?.repo?.id ?? null, file: ref?.files.length === 1 ? ref.files[0] : null };
}

/**
 * Removals from the base contract, { what, key, repo, file (base) }, and whether the change adds
 * any route key or schema entry: a candidate replacement for every removal (design spec section 4).
 */
function removalsOf(base, b, h) {
  const headKeys = new Set(h.routes.map((r) => r.key));
  const baseKeys = new Set(b.routes.map((r) => r.key));
  let added = [...headKeys].some((k) => !baseKeys.has(k));
  const removals = [];
  const removed = new Set();
  for (const r of b.routes) {
    if (headKeys.has(r.key) || removed.has(r.key)) continue;
    removed.add(r.key);
    removals.push({ what: `contract route ${r.key}`, key: r.key, repo: r.repo, file: r.file });
  }
  if (b.schema && h.schema) {
    const at = schemaFile(base, b);
    added ||= [...h.schema].some((e) => !b.schema.has(e));
    for (const e of b.schema) {
      if (!h.schema.has(e)) removals.push({ what: `${e.includes("=") ? "enum value" : "schema property"} ${e}`, key: e, ...at });
    }
  }
  return { removals, added };
}

/** S1.breaking and S1.expand-contract, located at the head contract file (the base file mapped through renames). */
function removalResults(head, base, renames) {
  const h = routesOf(head);
  if (unread(h)) return [];
  // No contract file at the base: this change introduces the contract, so nothing is removed.
  if (!base.st.refFiles(base.ws.profile?.contract?.path)?.files.length) return [];
  const b = routesOf(base);
  if (unread(b)) {
    return b.unverified.map((u) => ({ ...u, id: "S1.breaking", reason: u.reason.replace(/^(UNVERIFIED \([^)]*\)): /, "$1: at the base, "),
      file: atHead(renames, u.repo, u.file), line: null }));
  }
  const { removals, added } = removalsOf(base, b, h);
  const result = (id, x, reason) => diffResult(id, reason,
    { repo: x.repo, file: atHead(renames, x.repo, x.file), line: null, evidence: redact(x.key), match: redact(x.key) });
  return [
    ...removals.map((x) => result("S1.breaking", x,
      `UNVERIFIED (needs spec): this change removes ${x.what}; a spec must say the removal is intended and how clients migrate.`)),
    ...(added ? removals : []).map((x) => result("S1.expand-contract", x,
      `UNVERIFIED (needs spec): this change removes ${x.what} and adds a candidate replacement in the same change; `
      + "a spec must say how the expand and contract steps are sequenced, or why no old client can exist.")),
  ];
}

/**
 * S1.legacy, S1.breaking and S1.expand-contract: the head compared with the base.
 * @param {{ ws: object, st: object }} head
 * @param {{ ws: object, st: object }} base
 * @param {{ changed: Map<string, Map<string, Set<number>|null>>, renames: Map<string, Map<string, string>> }} diff
 */
export function runDiff(head, base, diff) {
  return [...legacyResults(head, base, diff), ...removalResults(head, base, diff?.renames)];
}
