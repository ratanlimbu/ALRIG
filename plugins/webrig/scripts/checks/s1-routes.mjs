// S1 contract routes: the routes a contract declares, by contract.style (DESIGN.md 6.2 S1).
// Node 22+, no dependencies. Not a check module: s1-contract.mjs matches these routes to handlers.
//
// routesOf(ctx) -> { routes, basePath, unverified, schema }
// - routes: { key: "GET /users/:param", method, path, repo, file, line, raw }, `raw` as written.
// - basePath: contract.basePath, else the path of OpenAPI servers[0].url, else "" (normalised; "/" is "").
// - unverified: S1.handlers results for what could not be read. A missing or unsupported profile key
//   is one location-less `UNVERIFIED (needs spec)`; an unreadable document, call or entry is an
//   `UNVERIFIED (candidate)` at its location.
// - schema: for `openapi` only, "<Schema>.<prop>" and "<Schema>.<prop>=<enum value>" from
//   components.schemas and Swagger 2 definitions ($ref is not followed); else null.
// Files are read only through the scan state's secret-gated lists (ctx.st).
import { shapesOf } from "../lib/js-shapes.mjs";
import { readYamlLite } from "../lib/yaml-lite.mjs";
import { isSourceFile } from "../lib/files.mjs";
import { toPosix, defaultCaseInsensitive } from "../lib/glob.mjs";
import { redact } from "../lib/secrets.mjs";

const ID = "S1.handlers";
const STYLES = ["openapi", "route-calls", "route-table"];
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];
const MAX_EVIDENCE = 300;

const isStr = (v) => typeof v === "string" && v !== "";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

const PARAM_SEGMENT = /^(?:\{[^/{}]*\}|:\w+)$/;

/**
 * Section 6.2: a whole segment `{name}` or `:name` becomes `:param` (`/things:batchGet` and
 * `/:id.json` stay as written), a query string is dropped, `//` collapses, a trailing `/` is
 * dropped (except for `/`); case is kept. Contract routes and handler paths both go through it.
 */
export function normalisePath(p) {
  const s = String(p).replace(/\?.*$/s, "").split("/").map((seg) => (PARAM_SEGMENT.test(seg) ? ":param" : seg)).join("/")
    .replace(/\/{2,}/g, "/");
  return s.length > 1 && s.endsWith("/") ? s.slice(0, -1) : s;
}

/** Section 6.2: the method upper-cased. */
export const normaliseMethod = (m) => String(m).toUpperCase();

/** An S1.handlers UNVERIFIED result; `at` gives repo, file, line, evidence and match (each null when left out). */
export function unverified(reason, at = {}) {
  return { id: ID, status: "UNVERIFIED", reason, repo: at.repo ?? null, file: at.file ?? null, line: at.line ?? null,
    evidence: at.evidence ?? null, match: at.match ?? null };
}

/** One location-less UNVERIFIED (needs spec) about a profile key. */
const needsSpec = (key, what) => unverified(`UNVERIFIED (needs spec): ${redact(what)}`, { match: key });

/** The trimmed, redacted, clipped text of a 1-based line, for evidence. */
export function lineText(lines, line) {
  return line ? clip(redact((lines[line - 1] ?? "").trim()), MAX_EVIDENCE) : null;
}

function route(method, raw, at) {
  const m = normaliseMethod(method);
  const path = normalisePath(raw);
  return { key: `${m} ${path}`, method: m, path, repo: at.repo, file: at.file, line: at.line, raw };
}

/** A base path as a prefix: normalised, with "/" read as "". */
function basePathOf(p) {
  const s = normalisePath(p);
  return s === "/" ? "" : s;
}

/** The path part of a server URL: absolute or protocol-relative URLs lose scheme and host. */
function serverPath(url) {
  let s = url.replace(/[?#].*$/, "");
  if (/^[^/]*:\/\//.test(s) || s.startsWith("//")) s = s.replace(/^[^/]*\/\/[^/]*/, "");
  if (s !== "" && !s.startsWith("/")) s = "/" + s;
  return basePathOf(s);
}

/**
 * @param {{ ws: object, st: object }} ctx
 * @returns {{ routes: object[], basePath: string, unverified: object[], schema: Set<string>|null }}
 */
export function routesOf(ctx) {
  const contract = isObj(ctx.ws.profile?.contract) ? ctx.ws.profile.contract : {};
  const out = { routes: [], basePath: typeof contract.basePath === "string" ? basePathOf(contract.basePath) : "", unverified: [], schema: null };
  const style = contract.style;
  if (!STYLES.includes(style)) {
    out.unverified.push(needsSpec("contract.style", isStr(style)
      ? `contract.style ${style} is not openapi, route-calls or route-table, so the contract routes are not read; set contract.style to one of them.`
      : "contract.style is not set, so the contract routes are not read; run scan or set contract.style to openapi, route-calls or route-table."));
  }
  const ref = contractFiles(ctx.st, contract.path, out.unverified);
  if (!ref || !STYLES.includes(style)) return out;

  if (style === "openapi") {
    readOpenApi(ctx.st, ref, contract, out);
    return out;
  }
  const key = style === "route-calls" ? "contract.routeFunction" : "contract.routesExport";
  const name = style === "route-calls" ? contract.routeFunction : contract.routesExport;
  if (!isStr(name)) {
    out.unverified.push(needsSpec(key, style === "route-calls"
      ? `${key} is not set, so the route-calls contract is not read; set it to the name of the function that defines each route.`
      : `${key} is not set, so the route-table contract is not read; set it to the name of the export that lists the routes.`));
    return out;
  }
  const files = ref.files.filter(isSourceFile);
  if (!files.length) {
    out.unverified.push(needsSpec("contract.path", `contract.path ${contract.path} holds no JS or TS file, so the contract routes are not read; correct contract.path.`));
    return out;
  }
  let found = false;
  for (const rel of files) {
    const at = { repo: ref.repo.id, file: rel };
    const text = ctx.st.readSource(ref.repo, rel);
    if (text === null) {
      out.unverified.push(unverified("UNVERIFIED (candidate): this contract file cannot be read, so its routes are not read; check that it is smaller than 2 MB.",
        { ...at, match: `${ref.repo.id}:${rel}` }));
      continue;
    }
    const shapes = shapesOf(text, ctx.st.tsFor(ref.repo));
    const lines = text.split(/\r\n|\r|\n/);
    found = (style === "route-calls" ? readCalls(shapes, name, at, lines, out) : readTable(shapes, name, at, lines, out)) || found;
    if (shapes.partial) {
      out.unverified.push(unverified("UNVERIFIED (candidate): reading this file stopped early, so routes after that point may be missing; reduce the nesting depth of the file.",
        { ...at, match: `${ref.repo.id}:${rel}` }));
    }
  }
  if (!found) {
    out.unverified.push(needsSpec(key, style === "route-calls"
      ? `no file under contract.path calls ${name}, so no contract route is read; check contract.routeFunction and contract.path.`
      : `no file under contract.path exports ${name}, so no contract route is read; check contract.routesExport and contract.path.`));
  }
  return out;
}

/** The scan state's files for contract.path, or null after pushing the UNVERIFIED that says why. */
function contractFiles(st, path, sink) {
  if (!isStr(path)) {
    sink.push(needsSpec("contract.path", "contract.path is not set, so the contract routes are not read; run scan or set contract.path to the contract file or folder."));
    return null;
  }
  const ref = st.refFiles(path);
  if (!ref?.repo) {
    sink.push(needsSpec("contract.path", `contract.path ${path} does not name a profiled repo that exists, so the contract routes are not read; write it as repoId:path with a repo id from the profile.`));
    return null;
  }
  if (!ref.files.length) {
    sink.push(needsSpec("contract.path", `contract.path ${path} names no file, so the contract routes are not read; correct contract.path.`));
    return null;
  }
  return ref;
}

// ---------------------------------------------------------------- openapi

/** The OpenAPI file of a ref: the file it names, else openapi.{json,yaml,yml} in the folder it names, else its only file. */
function openApiFile(ref) {
  const ci = defaultCaseInsensitive();
  const key = (s) => (ci ? s.toLowerCase() : s);
  const g = key(toPosix(ref.glob).replace(/^\.\//, "").replace(/\/+$/, ""));
  const exact = ref.files.find((f) => key(f) === g);
  if (exact) return exact;
  for (const name of ["openapi.json", "openapi.yaml", "openapi.yml"]) {
    const hit = ref.files.find((f) => key(f) === (g === "" || g === "." ? name : `${g}/${name}`));
    if (hit) return hit;
  }
  return ref.files.length === 1 ? ref.files[0] : null;
}

function readOpenApi(st, ref, contract, out) {
  const rel = openApiFile(ref);
  if (!rel) {
    out.unverified.push(needsSpec("contract.path", `contract.path ${contract.path} names no OpenAPI file, so the contract routes are not read; point it at the file or at a folder holding openapi.json, openapi.yaml or openapi.yml.`));
    return;
  }
  const at = { repo: ref.repo.id, file: rel };
  const fileRef = `${ref.repo.id}:${rel}`;
  const raw = st.readSource(ref.repo, rel);
  if (raw === null) {
    out.unverified.push(unverified("UNVERIFIED (candidate): the contract file cannot be read, so no contract route is read; check that it is smaller than 2 MB.", { ...at, match: fileRef }));
    return;
  }
  const text = raw.replace(/^﻿/, "");
  const lines = text.split(/\r\n|\r|\n/);
  const json = /\.json$/i.test(rel);
  let doc;
  if (json) {
    try {
      doc = JSON.parse(text);
    } catch (e) {
      const pos = /position (\d+)/.exec(String(e.message));
      const line = pos ? text.slice(0, Number(pos[1])).split(/\r\n|\r|\n/).length : null;
      out.unverified.push(unverified(`UNVERIFIED (candidate): the contract is not valid JSON${line ? ` at line ${line}` : ""}, so no contract route is read; fix the JSON.`,
        { ...at, line, evidence: lineText(lines, line), match: fileRef }));
      return;
    }
  } else {
    const y = readYamlLite(text);
    if (y.error) {
      const why = y.error.reason.replace(/\.$/, "");
      out.unverified.push(unverified(`UNVERIFIED (candidate): line ${y.error.line} of the contract cannot be read (${why.charAt(0).toLowerCase() + why.slice(1)}), so no contract route is read; rewrite that line in plain YAML or use JSON.`,
        { ...at, line: y.error.line, evidence: lineText(lines, y.error.line), match: fileRef }));
      return;
    }
    doc = y.value;
  }
  if (!isObj(doc) || !isObj(doc.paths)) {
    out.unverified.push(unverified("UNVERIFIED (candidate): the contract has no paths object, so no contract route is read; add paths or correct contract.path.", { ...at, match: fileRef }));
    return;
  }

  const pathsLine = keyLine(lines, "paths", 1) ?? 1;
  for (const [rawPath, item] of Object.entries(doc.paths)) {
    const itemLine = keyLine(lines, rawPath, pathsLine) ?? pathsLine;
    if (item === null) continue;
    if (!isObj(item) || Object.hasOwn(item, "$ref")) {
      out.unverified.push(unverified(`UNVERIFIED (candidate): path ${rawPath} is not an inline path item, so its routes are not read; define its operations under the path.`,
        { ...at, line: itemLine, evidence: lineText(lines, itemLine), match: rawPath }));
      continue;
    }
    for (const m of METHODS) {
      if (Object.hasOwn(item, m)) out.routes.push(route(m, rawPath, { ...at, line: keyLine(lines, m, itemLine) ?? itemLine }));
    }
  }

  out.schema = new Set();
  for (const group of [doc.components?.schemas, doc.definitions]) {
    if (!isObj(group)) continue;
    for (const [name, schema] of Object.entries(group)) {
      if (!isObj(schema?.properties)) continue;
      for (const [prop, def] of Object.entries(schema.properties)) {
        out.schema.add(`${name}.${prop}`);
        if (Array.isArray(def?.enum)) {
          for (const v of def.enum) out.schema.add(`${name}.${prop}=${v !== null && typeof v === "object" ? JSON.stringify(v) : String(v)}`);
        }
      }
    }
  }

  if (typeof contract.basePath !== "string" && Array.isArray(doc.servers) && isStr(doc.servers[0]?.url)) out.basePath = serverPath(doc.servers[0].url);
}

/**
 * The 1-based line, at or after `from`, holding `key` as a mapping key: quoted (JSON or YAML) or
 * plain (YAML), followed by `:`. Null when not found. Used for locations only.
 */
function keyLine(lines, key, from) {
  const forms = [JSON.stringify(key), `'${key.replace(/'/g, "''")}'`, key];
  for (let i = Math.max(0, from - 1); i < lines.length; i++) {
    const s = lines[i];
    for (const f of forms) {
      for (let k = s.indexOf(f); k >= 0; k = s.indexOf(f, k + 1)) {
        const before = k === 0 ? " " : s[k - 1];
        if (/[\s{,-]/.test(before) && /^\s*:/.test(s.slice(k + f.length))) return i + 1;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------- route-calls and route-table

/** The literal string of an Expr: a string, or a template with no substitution; else null. */
export function literal(e) {
  if (e?.kind === "string") return e.value;
  if (e?.kind === "template" && e.quasis.length === 1) return e.quasis[0];
  return null;
}

/** { method, path } of an object literal with literal method and path, else null. */
function entryOf(e) {
  if (e?.kind !== "object") return null;
  const prop = (k) => literal(e.props.find((p) => p.key === k)?.value);
  const method = prop("method");
  const path = prop("path");
  return method !== null && path !== null ? { method, path } : null;
}

/** A short, stable text for an Expr: what the UNVERIFIED item matched. */
export function describe(e) {
  if (!e) return "";
  switch (e.kind) {
    case "string": return JSON.stringify(e.value);
    case "template": return "`…`";
    case "object": return `{ ${e.props.map((p) => p.key).join(", ")} }`;
    case "array": return "[…]";
    case "ident": return e.path.join(".");
    case "call": return `${e.callee.join(".")}(${e.args.length ? "…" : ""})`;
    case "regex": return `/${e.source}/`;
    default: return e.idents?.length ? e.idents.join(" ") : "…";
  }
}

/** Routes of the calls to `fn` in one file; true when the file calls it at all. */
function readCalls(shapes, fn, at, lines, out) {
  const want = fn.split(".");
  let found = false;
  for (const call of shapes.calls) {
    if (call.callee.length < want.length || call.callee.slice(-want.length).join(".") !== fn) continue;
    found = true;
    const entry = entryOf(call.args[0]);
    if (entry) {
      out.routes.push(route(entry.method, entry.path, { ...at, line: call.line }));
    } else {
      out.unverified.push(unverified(`UNVERIFIED (candidate): this ${fn} call does not pass an object literal with string method and path, so its route is not read; write method and path as string literals.`,
        { ...at, line: call.line, evidence: lineText(lines, call.line), match: redact(`${fn}(${describe(call.args[0])})`) }));
    }
  }
  return found;
}

/** Routes of the export `name` in one file; true when the file exports it. */
function readTable(shapes, name, at, lines, out) {
  const value = shapes.exports.get(name);
  if (!value) return false;
  const items = value.kind === "array" ? value.items : value.kind === "object" ? value.props.map((p) => p.value) : null;
  if (!items) {
    out.unverified.push(unverified(`UNVERIFIED (candidate): ${name} is not an array or object literal, so its routes are not read; export the routes as a literal.`,
      { ...at, line: value.line, evidence: lineText(lines, value.line), match: redact(`${name} = ${describe(value)}`) }));
    return true;
  }
  for (const item of items) {
    const entry = entryOf(item);
    if (entry) {
      out.routes.push(route(entry.method, entry.path, { ...at, line: item.line }));
    } else {
      out.unverified.push(unverified(`UNVERIFIED (candidate): this ${name} entry is not an object literal with string method and path, so its route is not read; write method and path as string literals.`,
        { ...at, line: item.line, evidence: lineText(lines, item.line), match: redact(describe(item)) }));
    }
  }
  return true;
}
