// S4 identity: isolation keys, token storage and tenant binding (DESIGN.md 6.2 S4).
// Node 22+, no dependencies. Check module of checks/index.mjs. S4.api-token and S4.outbound are
// judged; the registry gives both their placeholders.
//
// run(ctx) gives:
// - S4.spa, over the source files of the `spa` tier: an UNVERIFIED (candidate) at each
//   - call whose callee ends in localStorage.setItem or sessionStorage.setItem (window.… included);
//   - assignment to a property of localStorage or sessionStorage (`localStorage.x = v`,
//     `localStorage["x"] = v`, window.… included);
//   whose key or value names an identifier matching /token|jwt|bearer|credential/i. The identifiers
//   of an Expr are its path, its `idents`, and those of its parts (call callee, receiver and
//   arguments, object keys and values, array items). Known limit: a string key is not an identifier,
//   so `localStorage.setItem("accessToken", v)` is seen only when `v` names one; an assigned
//   property name (`localStorage.token`, `localStorage["token"]`) counts as the key's identifier.
// - S4.isolation, over the source files of the `api` tier and the `worker` tier when held: for each
//   identity.keyedCalls entry { module, methods, keyArg }, a checked call is `[local, m]`, with
//   `local` bound (import * / default / named, or require) from a specifier that resolves (same-file
//   import graph edge) to a file of `module`, or `[local]` bound by a named import of `m`; m in
//   methods. Its argument keyArg is
//   - a string, or a template with no substitution: FAIL;
//   - a template whose idents miss the identity.isolationIdentifiers of an identity.isolationKey
//     part: FAIL naming the missing parts;
//   - anything else, or missing: UNVERIFIED (candidate).
//   identity.keyedCalls empty or null: one location-less UNVERIFIED (needs spec). With
//   identity.isolationKey empty or null, one UNVERIFIED (needs spec) and every checked key is a
//   candidate; with identity.isolationIdentifiers not listing each part, one UNVERIFIED (needs
//   spec) and templates are candidates (a fixed string still fails).
// - S4.binding, over the files under identity.bindingPath (a repoId:glob, or a list of them): an
//   UNVERIFIED (candidate) at each read of email, preferred_username or upn, by member access
//   (a member that is the target of an assignment on its line is a write, not a read) or by
//   destructuring. identity.bindingPath null: one location-less UNVERIFIED (needs spec).
// Each part gives one location-less PASS when it examined something and found nothing else.
// Files are read only through the scan state's secret-gated lists (ctx.st).
import { shapesOf } from "../lib/js-shapes.mjs";
import { isSourceFile } from "../lib/files.mjs";
import { redact } from "../lib/secrets.mjs";
import { unverified, lineText, describe, literal } from "./s1-routes.mjs";

const SPA = "S4.spa";
const ISOLATION = "S4.isolation";
const BINDING = "S4.binding";

export const CHECK = { id: "S4", parts: [
  { id: SPA, tiers: ["spa"], diffOnly: false },
  { id: ISOLATION, tiers: ["api"], diffOnly: false },
  { id: BINDING, tiers: ["api"], diffOnly: false },
] };

const STORAGES = new Set(["localStorage", "sessionStorage"]);
const TOKEN_NAME = /token|jwt|bearer|credential/i;
const CLAIMS = new Set(["email", "preferred_username", "upn"]);

const isStr = (v) => typeof v === "string" && v !== "";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strList = (v) => (Array.isArray(v) ? v.filter(isStr) : isStr(v) ? [v] : []);

/** An S4 result on the shared S1 builder; the reason passes through redact(). */
const result = (id, status, reason, at = {}) => ({ ...unverified(redact(reason), at), id, status });

/** One location-less UNVERIFIED (needs spec) about an identity.* profile key. */
const needsSpec = (id, key, what) => result(id, "UNVERIFIED", `UNVERIFIED (needs spec): ${what}`, { match: key });

/** A location for a finding in a file read by `read`. */
const at = (info, line, match) => ({ repo: info.repo.id, file: info.rel, line, evidence: lineText(info.lines, line), match: redact(match) });

/**
 * Reads files once per run: { repo, rel, abs, shapes, lines } or null when unreadable.
 * @param {object} st scan state
 */
function reader(st) {
  const cache = new Map();
  return (repo, rel) => {
    const k = `${repo.id}\u0000${rel}`;
    if (!cache.has(k)) {
      const text = st.readSource(repo, rel);
      cache.set(k, text === null ? null
        : { repo, rel, abs: st.absOf(repo, rel), shapes: shapesOf(text, st.tsFor(repo)), lines: text.split(/\r\n|\r|\n/) });
    }
    return cache.get(k);
  };
}

/** The UNVERIFIED (candidate) for a file that cannot be read, or whose reading stopped early. */
function fileDoubt(id, repo, rel, partial, what) {
  const reason = partial
    ? `UNVERIFIED (candidate): reading this file stopped early, so ${what} after that point may be missed; reduce the nesting depth of the file.`
    : `UNVERIFIED (candidate): this file cannot be read, so ${what} in it are not checked; check that it is smaller than 2 MB.`;
  return result(id, "UNVERIFIED", reason, { repo: repo.id, file: rel, match: `${repo.id}:${rel}` });
}

/**
 * Runs `each(info)` over the source files of `scope` (Map repoId -> Set rel), pushing a file
 * doubt for an unreadable or partial file. True when a source file was in scope.
 */
function eachFile(st, read, scope, id, what, out, each) {
  let examined = false;
  for (const repo of st.repos) {
    for (const rel of scope.get(repo.id) ?? []) {
      if (!isSourceFile(rel)) continue;
      examined = true;
      const info = read(repo, rel);
      if (!info) { out.push(fileDoubt(id, repo, rel, false, what)); continue; }
      each(info);
      if (info.shapes.partial) out.push(fileDoubt(id, repo, rel, true, what));
    }
  }
  return examined;
}

/** Every identifier an Expr names: path, idents, and those of its parts. */
function namesOf(e, into = []) {
  if (!e || typeof e !== "object") return into;
  if (e.kind === "ident") into.push(...e.path);
  else if (e.kind === "template" || e.kind === "other") into.push(...e.idents);
  else if (e.kind === "call") { into.push(...e.callee); namesOf(e.receiver, into); for (const a of e.args) namesOf(a, into); }
  else if (e.kind === "object") for (const p of e.props) { into.push(p.key); namesOf(p.value, into); }
  else if (e.kind === "array") for (const x of e.items) namesOf(x, into);
  return into;
}

// ---------------------------------------------------------------- S4.spa

function spa(ctx, read) {
  const st = ctx.st;
  const out = [];
  const token = (names) => names.some((n) => TOKEN_NAME.test(n));
  const reason = "UNVERIFIED (candidate): this browser-storage write may hold a token, which belongs only in the MSAL cache; keep tokens out of localStorage and sessionStorage.";
  const examined = eachFile(st, read, st.tierFiles("spa"), SPA, "token storage", out, (info) => {
    const found = [];
    for (const call of info.shapes.calls) {
      const c = call.callee;
      if (c.length < 2 || c[c.length - 1] !== "setItem" || !STORAGES.has(c[c.length - 2])) continue;
      if (!token([...namesOf(call.args[0]), ...namesOf(call.args[1])])) continue;
      found.push({ line: call.line, match: `${c.join(".")}(${call.args.map(describe).join(", ")})` });
    }
    for (const a of info.shapes.assigns) {
      const s = a.target[0] === "window" ? 1 : 0;
      if (a.target.length < s + 2 || !STORAGES.has(a.target[s])) continue;
      if (!token([...a.target.slice(s + 1), ...namesOf(a.value)])) continue;
      found.push({ line: a.line, match: `${a.target.join(".")} = ${describe(a.value)}` });
    }
    found.sort((x, y) => x.line - y.line);
    for (const f of found) out.push(result(SPA, "UNVERIFIED", reason, at(info, f.line, f.match)));
  });
  if (!out.length && examined) out.push(result(SPA, "PASS", "No token is written to browser storage.", { match: "no token in browser storage" }));
  return out;
}

// ---------------------------------------------------------------- S4.isolation

/** A short, stable text for a cache key: a template keeps its fixed parts. */
const keyText = (e) => (e?.kind === "template" ? `\`${e.quasis.join("${…}")}\`` : describe(e));

/**
 * The keyedCalls entries that can be checked: { module, methods, keyArg, abs: Set } with the
 * absolute paths of the module's files; an entry that cannot be read is an UNVERIFIED (needs spec).
 */
function keyedModules(ctx, keyedCalls, out) {
  const st = ctx.st;
  const mods = [];
  for (const entry of keyedCalls) {
    const methods = isObj(entry) ? strList(entry.methods) : [];
    if (!isObj(entry) || !isStr(entry.module) || !methods.length || !Number.isInteger(entry.keyArg) || entry.keyArg < 0) {
      out.push(needsSpec(ISOLATION, "identity.keyedCalls", "an identity.keyedCalls entry is not { module, methods, keyArg }, so its calls are not checked; give it a repoId:path module, a list of method names and a zero-based keyArg."));
      continue;
    }
    const ref = st.refFiles(entry.module);
    if (!ref?.repo) {
      const known = ref && ctx.ws.repos.some((r) => r.id === ref.repoId);
      out.push(needsSpec(ISOLATION, "identity.keyedCalls", known
        ? `identity.keyedCalls module ${entry.module} is in repo ${ref.repoId}, which is not checked out, so its calls are not checked; check the repo out.`
        : `identity.keyedCalls module ${entry.module} does not name a profiled repo, so its calls are not checked; write it as repoId:path with a repo id from the profile.`));
      continue;
    }
    const files = ref.files.filter(isSourceFile);
    if (!files.length) {
      out.push(needsSpec(ISOLATION, "identity.keyedCalls", `identity.keyedCalls module ${entry.module} names no JS or TS file, so its calls are not checked; correct the module.`));
      continue;
    }
    mods.push({ methods: new Set(methods), keyArg: entry.keyArg, abs: new Set(files.map((f) => st.absOf(ref.repo, f))) });
  }
  return mods;
}

/** The checked calls of one file: { call, mod } for each call on a binding of a keyed module. */
function checkedCalls(info, graph, mods) {
  const edges = graph.get(info.abs) ?? [];
  const found = [];
  for (const mod of mods) {
    const fromModule = (spec) => edges.some((e) => e.specifier === spec && e.target.kind === "file" && mod.abs.has(e.target.path));
    const whole = new Set();   // `local.m(…)`: local bound as *, default or a named import
    const named = new Set();   // `local(…)`: local a named import of m
    for (const b of info.shapes.bindings) {
      if (!fromModule(b.specifier)) continue;
      whole.add(b.local);
      if (b.imported !== "*" && b.imported !== "default" && mod.methods.has(b.imported)) named.add(b.local);
    }
    if (!whole.size) continue;
    for (const call of info.shapes.calls) {
      if (call.receiver) continue;
      const c = call.callee;
      if ((c.length === 2 && whole.has(c[0]) && mod.methods.has(c[1])) || (c.length === 1 && named.has(c[0]))) found.push({ call, mod });
    }
  }
  return found.sort((x, y) => x.call.line - y.call.line);
}

function isolation(ctx, read) {
  const st = ctx.st;
  const identity = isObj(ctx.ws.profile?.identity) ? ctx.ws.profile.identity : {};
  const keyedCalls = Array.isArray(identity.keyedCalls) ? identity.keyedCalls : [];
  if (!keyedCalls.length) {
    return [needsSpec(ISOLATION, "identity.keyedCalls", "identity.keyedCalls is not set, so no cache or shared-state key is checked for isolation; run scan or list the keyed calls in identity.keyedCalls.")];
  }
  const out = [];
  const parts = strList(identity.isolationKey);
  if (!parts.length) {
    out.push(needsSpec(ISOLATION, "identity.isolationKey", "identity.isolationKey is not set, so cache keys are not checked for isolation; run scan or set identity.isolationKey to the parts that scope data."));
  }
  const ids = isObj(identity.isolationIdentifiers) ? identity.isolationIdentifiers : {};
  const unlisted = parts.filter((p) => !strList(ids[p]).length);
  if (unlisted.length) {
    out.push(needsSpec(ISOLATION, "identity.isolationIdentifiers", `identity.isolationIdentifiers has no identifiers for ${unlisted.join(", ")}, so template cache keys are not checked; run scan or list the identifiers of each isolation key part.`));
  }
  const mods = keyedModules(ctx, keyedCalls, out);
  if (!mods.length) return out;

  // Section 6.2 S4: the part reads the api tier, and the worker tier when held.
  const scope = new Map(st.repos.map((r) => [r.id, new Set()]));
  for (const tier of ["api", "worker"]) for (const [id, files] of st.tierFiles(tier)) for (const f of files) scope.get(id).add(f);
  const graph = st.getGraph();
  const findings = [];
  const examined = eachFile(st, read, scope, ISOLATION, "cache calls", findings, (info) => {
    for (const { call, mod } of checkedCalls(info, graph, mods)) {
      const head = call.callee.join(".");
      if (call.args.length <= mod.keyArg) {
        findings.push(result(ISOLATION, "UNVERIFIED", `UNVERIFIED (candidate): this call has no argument at keyArg ${mod.keyArg}, so its cache key is not checked; check keyArg in identity.keyedCalls.`,
          at(info, call.line, `${head}()`)));
        continue;
      }
      const key = call.args[mod.keyArg];
      const loc = at(info, call.line, `${head}(${keyText(key)})`);
      if (!parts.length) {
        findings.push(result(ISOLATION, "UNVERIFIED", "UNVERIFIED (candidate): this cache key is not checked, because identity.isolationKey is not set; set identity.isolationKey.", loc));
      } else if (literal(key) !== null) {
        findings.push(result(ISOLATION, "FAIL", `Cache key is a fixed string, so it is shared across ${parts.join(", ")}; build it from the isolation identifiers.`, loc));
      } else if (key.kind === "template" && unlisted.length) {
        findings.push(result(ISOLATION, "UNVERIFIED", "UNVERIFIED (candidate): this cache key is a template, but identity.isolationIdentifiers is not complete, so its isolation parts are not checked; set identity.isolationIdentifiers.", loc));
      } else if (key.kind === "template") {
        const missing = parts.filter((p) => !strList(ids[p]).some((n) => key.idents.includes(n)));
        if (missing.length) findings.push(result(ISOLATION, "FAIL", `Cache key does not include ${missing.join(", ")}; build it from the isolation identifiers.`, loc));
      } else {
        findings.push(result(ISOLATION, "UNVERIFIED", "UNVERIFIED (candidate): this cache key is not a string or template literal, so its isolation parts are not checked; build the key in a template literal from the isolation identifiers.", loc));
      }
    }
  });
  out.push(...findings);
  if (!out.length && examined) out.push(result(ISOLATION, "PASS", "Every checked cache key includes the isolation key.", { match: "cache keys isolated" }));
  return out;
}

// ---------------------------------------------------------------- S4.binding

function binding(ctx, read) {
  const st = ctx.st;
  const identity = isObj(ctx.ws.profile?.identity) ? ctx.ws.profile.identity : {};
  const refs = strList(identity.bindingPath);
  if (!refs.length) {
    return [needsSpec(BINDING, "identity.bindingPath", "identity.bindingPath is not set, so tenant binding is not checked for editable claims; run scan or set it to the tenant-binding code.")];
  }
  const out = [];
  const scope = new Map(st.repos.map((r) => [r.id, new Set()]));
  for (const value of refs) {
    const ref = st.refFiles(value);
    if (!ref?.repo) {
      const known = ref && ctx.ws.repos.some((r) => r.id === ref.repoId);
      out.push(needsSpec(BINDING, "identity.bindingPath", known
        ? `identity.bindingPath ${value} is in repo ${ref.repoId}, which is not checked out, so tenant binding there is not checked; check the repo out.`
        : `identity.bindingPath ${value} does not name a profiled repo, so tenant binding there is not checked; write it as repoId:glob with a repo id from the profile.`));
      continue;
    }
    for (const f of ref.files) scope.get(ref.repo.id).add(f);
  }
  const reason = (claim) => `UNVERIFIED (candidate): tenant binding reads the ${claim} claim, which the user can change; bind by the tenant id and the stored link instead.`;
  const examined = eachFile(st, read, scope, BINDING, "claim reads", out, (info) => {
    const found = [];
    const writes = new Set(info.shapes.assigns.map((a) => `${a.line}\u0000${a.target.join(".")}`));
    for (const m of info.shapes.members) {
      if (!CLAIMS.has(m.prop)) continue;
      const text = `${m.object.join(".")}.${m.prop}`;
      if (writes.has(`${m.line}\u0000${text}`)) continue;
      found.push({ line: m.line, claim: m.prop, match: `${m.prop}: ${text}` });
    }
    for (const d of info.shapes.destructured) {
      for (const n of d.names) if (CLAIMS.has(n)) found.push({ line: d.line, claim: n, match: `${n}: { ${d.names.join(", ")} }` });
    }
    found.sort((x, y) => x.line - y.line);
    for (const f of found) out.push(result(BINDING, "UNVERIFIED", reason(f.claim), at(info, f.line, f.match)));
  });
  if (!out.length && examined) out.push(result(BINDING, "PASS", "Tenant binding reads no editable claim.", { match: "no editable claim in binding" }));
  return out;
}

/**
 * S4.spa, S4.isolation and S4.binding results.
 * @param {{ ws: object, st: object }} ctx
 */
export function run(ctx) {
  const read = reader(ctx.st);
  return [...spa(ctx, read), ...isolation(ctx, read), ...binding(ctx, read)];
}
