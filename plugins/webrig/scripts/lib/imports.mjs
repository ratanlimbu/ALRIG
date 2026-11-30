// Import specifiers, module resolution and the import graph. No dependencies; Node 22+.
// TypeScript is used when the scanned repository has it installed; otherwise a text parser and a
// probing resolver stand in. Nothing here loads TypeScript unless asked to (the write guard never is).
import { createRequire } from "node:module";
import { statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { SOURCE_EXTENSIONS, isSourceFile, readText } from "./files.mjs";

// After one of these characters (or a keyword below), `/` starts a regex literal, not a division.
const REGEX_AFTER = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^"]);
const REGEX_KEYWORDS = /(?:^|[^\w$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;

/**
 * The source with comments, template literals and regex literals blanked (newlines kept), so
 * only code and plain quoted strings remain. Quoted strings are kept as they are.
 */
function blankNonCode(src) {
  const out = src.split("");
  const n = src.length;
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) if (out[k] !== "\n") out[k] = " ";
  };
  let lastSignificant = "";
  let i = 0;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      let j = src.indexOf("\n", i);
      if (j < 0) j = n;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === "/" && d === "*") {
      let j = src.indexOf("*/", i + 2);
      j = j < 0 ? n : j + 2;
      blank(i, j);
      i = j;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      i = j + 1;
      lastSignificant = c;
      continue;
    }
    if (c === "`") {
      // Template literal: blanked whole, including any ${…} (nesting tracked by braces), unless it
      // is one specifier-like word with no substitution, as in require(`redis`).
      let j = i + 1;
      let depth = 0;
      while (j < n) {
        const e = src[j];
        if (e === "\\") { j += 2; continue; }
        if (depth === 0 && e === "`") break;
        if (e === "$" && src[j + 1] === "{") { depth++; j += 2; continue; }
        if (depth > 0 && e === "}") depth--;
        j++;
      }
      if (!/^[^\s'"`\\$]+$/.test(src.slice(i + 1, j))) blank(i, j + 1);
      i = j + 1;
      lastSignificant = "`";
      continue;
    }
    if (c === "/") {
      const before = src.slice(Math.max(0, i - 12), i).trimEnd();
      if (REGEX_AFTER.has(lastSignificant) || REGEX_KEYWORDS.test(before)) {
        let j = i + 1;
        let inClass = false;
        while (j < n && src[j] !== "\n") {
          const e = src[j];
          if (e === "\\") { j += 2; continue; }
          if (e === "[") inClass = true;
          else if (e === "]") inClass = false;
          else if (e === "/" && !inClass) break;
          j++;
        }
        blank(i, j + 1);
        i = j + 1;
        lastSignificant = "/";
        continue;
      }
    }
    if (!/\s/.test(c)) lastSignificant = c;
    i++;
  }
  return out.join("");
}

// A quoted string, or a template literal left unblanked above (no substitution).
const STR = String.raw`(['"\x60])([^'"\x60\n]+)\1`;
const NOT_MEMBER = String.raw`(?<![\w$.])`;
const FORMS = [
  new RegExp(String.raw`${NOT_MEMBER}import\s+(?!\()[^'"\x60;]*?\bfrom\s*${STR}`, "g"),
  new RegExp(String.raw`${NOT_MEMBER}import\s*${STR}`, "g"),
  new RegExp(String.raw`${NOT_MEMBER}export\s+[^'"\x60;]*?\bfrom\s*${STR}`, "g"),
  new RegExp(String.raw`${NOT_MEMBER}require\s*\(\s*${STR}\s*\)`, "g"),
  new RegExp(String.raw`${NOT_MEMBER}import\s*\(\s*${STR}`, "g"),
];

/** Specifiers with the index of their first character, in source order. */
function textEntries(source) {
  if (typeof source !== "string" || source === "") return [];
  const code = blankNonCode(source);
  // Keyed by the specifier's position, so text matched by two forms counts once.
  const found = new Map();
  for (const re of FORMS) {
    for (const m of code.matchAll(re)) {
      const at = m.index + m[0].lastIndexOf(m[1] + m[2]);
      found.set(at, m[2]);
    }
  }
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map(([index, specifier]) => ({ specifier, index }));
}

/**
 * Literal specifiers of `import … from "x"`, `import "x"`, `export … from "x"`, `require("x")`
 * and `import("x")` (also with a template literal that has no substitution), in source order,
 * ignoring comments and other template literals.
 * @param {string} source
 * @returns {string[]}
 */
export function parseImportsText(source) {
  return textEntries(source).map((e) => e.specifier);
}

/** The repository's own TypeScript compiler, or null when it has none. */
export function loadTypeScript(repoRoot) {
  try {
    const ts = createRequire(join(repoRoot, "package.json"))("typescript");
    return ts && typeof ts.preProcessFile === "function" && typeof ts.resolveModuleName === "function" ? ts : null;
  } catch {
    return null;
  }
}

function tsEntries(source, ts) {
  if (typeof source !== "string" || source === "") return [];
  // pos is the specifier's first character, just inside its quote.
  return ts.preProcessFile(source, true, true).importedFiles.map((f) => ({ specifier: f.fileName, index: f.pos }));
}

/** Import specifiers of a source text: by TypeScript when given, else by the text parser. */
export function parseImports(source, ts) {
  return (ts ? tsEntries(source, ts) : textEntries(source)).map((e) => e.specifier);
}

/** Import specifiers of a source text with the 1-based line each sits on. */
export function importEntries(source, ts) {
  if (typeof source !== "string") return [];
  const entries = ts ? tsEntries(source, ts) : textEntries(source);
  const starts = [0];
  for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) starts.push(i + 1);
  return entries.map(({ specifier, index }) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= index) lo = mid; else hi = mid - 1;
    }
    return { specifier, line: lo + 1 };
  });
}

// ---------------------------------------------------------------- resolution

export const isRelativeSpecifier = (spec) =>
  spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");

/** Package name of a bare specifier: its first segment, or the first two for an @scope. */
export function packageName(spec) {
  const parts = spec.split("/");
  return spec.startsWith("@") && parts.length > 1 ? `${parts[0]}/${parts[1]}` : parts[0];
}

const JS_TO_TS = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

const tsconfigCache = new Map();

/** tsconfig.json as data (comments and trailing commas allowed), or null; memoised per path. */
function readTsconfig(path) {
  if (!tsconfigCache.has(path)) tsconfigCache.set(path, parseTsconfig(path));
  return tsconfigCache.get(path);
}

/** The text without each comma that only whitespace separates from a `}` or `]`; string contents are left alone. */
function dropTrailingCommas(code) {
  let out = "";
  let inString = false;
  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (inString) {
      out += c;
      if (c === "\\") out += code[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === ",") {
      let j = i + 1;
      while (j < code.length && /\s/.test(code[j])) j++;
      if (code[j] === "}" || code[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** JSON text that may carry a BOM, comments and trailing commas (tsconfig, editor workspaces), as data; null when it does not parse. */
export function parseJsonc(text) {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(dropTrailingCommas(blankNonCode(text.replace(/^\uFEFF/, ""))));
  } catch {
    return null;
  }
}

function parseTsconfig(path) {
  const data = parseJsonc(readText(path));
  return data && typeof data === "object" ? data : null;
}

/**
 * The file a relative specifier names, by extension probing: the path as written, a .js-family
 * extension swapped for its TypeScript one, each source extension appended, then /index plus each.
 * `isFile` decides what exists, so a caller can probe against a list instead of the disk.
 */
export function probeModule(base, isFile) {
  if (isFile(base)) return base;
  const lower = base.toLowerCase();
  for (const [js, tsList] of Object.entries(JS_TO_TS)) {
    if (!lower.endsWith(js)) continue;
    for (const ext of tsList) {
      const p = base.slice(0, -js.length) + ext;
      if (isFile(p)) return p;
    }
  }
  for (const ext of SOURCE_EXTENSIONS) if (isFile(base + ext)) return base + ext;
  for (const ext of SOURCE_EXTENSIONS) if (isFile(join(base, "index" + ext))) return join(base, "index" + ext);
  return null;
}

function fallbackResolver(repoRoot, fileTest) {
  const known = new Map();
  const isFile = fileTest ?? ((p) => {
    let v = known.get(p);
    if (v === undefined) {
      try { v = statSync(p).isFile(); } catch { v = false; }
      known.set(p, v);
    }
    return v;
  });

  const config = readTsconfig(join(repoRoot, "tsconfig.json"));
  const options = config && config.compilerOptions && typeof config.compilerOptions === "object" ? config.compilerOptions : {};
  const baseUrl = typeof options.baseUrl === "string" ? resolve(repoRoot, options.baseUrl) : null;
  const pathsBase = baseUrl ?? repoRoot;
  const paths = options.paths && typeof options.paths === "object"
    ? Object.entries(options.paths).filter(([k, v]) => Array.isArray(v) && (k.match(/\*/g) ?? []).length <= 1)
    : [];

  /** Targets of the paths pattern with the longest prefix that matches, with * substituted. */
  const mapped = (spec) => {
    let best = null;
    for (const [pattern, targets] of paths) {
      const star = pattern.indexOf("*");
      let sub = "";
      if (star < 0) {
        if (spec !== pattern) continue;
      } else {
        const pre = pattern.slice(0, star);
        const post = pattern.slice(star + 1);
        if (spec.length < pre.length + post.length || !spec.startsWith(pre) || !spec.endsWith(post)) continue;
        sub = spec.slice(pre.length, spec.length - post.length);
      }
      const rank = star < 0 ? Infinity : star;
      if (!best || rank > best.rank) {
        best = { rank, list: targets.filter((x) => typeof x === "string").map((x) => x.replace("*", sub)) };
      }
    }
    return best ? best.list : [];
  };

  return (spec, fromAbs) => {
    if (typeof spec !== "string" || spec === "") return { kind: "unresolved" };
    if (isRelativeSpecifier(spec) || isAbsolute(spec)) {
      const hit = probeModule(resolve(dirname(fromAbs), spec), isFile);
      return hit ? { kind: "file", path: hit } : { kind: "unresolved" };
    }
    for (const target of mapped(spec)) {
      const hit = probeModule(resolve(pathsBase, target), isFile);
      if (hit) return { kind: "file", path: hit };
    }
    if (baseUrl) {
      const hit = probeModule(resolve(baseUrl, spec), isFile);
      if (hit) return { kind: "file", path: hit };
    }
    return { kind: "package", name: packageName(spec) };
  };
}

function typeScriptResolver(repoRoot, ts, fallback) {
  let options = {};
  const configPath = join(repoRoot, "tsconfig.json");
  try {
    if (ts.sys.fileExists(configPath)) {
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      if (read.config) options = ts.parseJsonConfigFileContent(read.config, ts.sys, repoRoot, undefined, configPath).options;
    }
  } catch {
    options = {};
  }
  options = { ...options, allowJs: true };
  if (options.moduleResolution === undefined) {
    options.moduleResolution = ts.ModuleResolutionKind.Node10 ?? ts.ModuleResolutionKind.NodeJs;
  }
  let cache;
  try { cache = ts.createModuleResolutionCache(repoRoot, (x) => x, options); } catch { cache = undefined; }
  return (spec, fromAbs) => {
    let found = null;
    try { found = ts.resolveModuleName(spec, fromAbs, options, ts.sys, cache).resolvedModule ?? null; } catch { found = null; }
    if (!found) return fallback(spec, fromAbs);
    const file = found.resolvedFileName;
    if (found.isExternalLibraryImport || /[\\/]node_modules[\\/]/.test(file)) {
      if (!isRelativeSpecifier(spec) && !isAbsolute(spec)) return { kind: "package", name: packageName(spec) };
      const m = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(file);
      return { kind: "package", name: m ? m[1].replace(/\\/g, "/") : packageName(spec) };
    }
    return { kind: "file", path: resolve(file) };
  };
}

/**
 * A module resolver for one repository: TypeScript's module resolution when `ts` is given (a name
 * it cannot resolve falls back), else extension probing plus tsconfig `paths` and `baseUrl`.
 * `opts.isFile` replaces the disk check of the probing resolver, so a caller can resolve against
 * a set of paths (files that do not exist yet) with no disk access.
 * @returns {(specifier: string, fromAbs: string) =>
 *   { kind: "file", path: string } | { kind: "package", name: string } | { kind: "unresolved" }}
 */
export function createResolver(repoRoot, ts, opts = {}) {
  const fallback = fallbackResolver(repoRoot, typeof opts.isFile === "function" ? opts.isFile : null);
  return ts ? typeScriptResolver(repoRoot, ts, fallback) : fallback;
}

// ---------------------------------------------------------------- graph

const pathKey = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);

/**
 * Import graph of a repository's source files (repo-relative POSIX `files`), keyed by absolute
 * path. Each edge has the specifier, its resolved target and the 1-based line of the import. A
 * file that cannot be read has no edges.
 * @returns {Map<string, { specifier: string, target: object, line: number }[]>}
 */
export function buildImportGraph(repoRoot, files, ts) {
  const resolveSpec = createResolver(repoRoot, ts);
  const graph = new Map();
  const byKey = new Map();
  for (const rel of files) {
    if (!isSourceFile(rel)) continue;
    const abs = join(repoRoot, ...rel.split("/"));
    graph.set(abs, []);
    byKey.set(pathKey(abs), abs);
  }
  for (const abs of graph.keys()) {
    const text = readText(abs);
    if (text === null) continue;
    let entries;
    try { entries = importEntries(text, ts); } catch { entries = importEntries(text, null); }
    graph.set(abs, entries.map(({ specifier, line }) => {
      const target = resolveSpec(specifier, abs);
      // The graph's own spelling of a file, so a target and its key compare equal.
      if (target.kind === "file") target.path = byKey.get(pathKey(target.path)) ?? target.path;
      return { specifier, target, line };
    }));
  }
  return graph;
}

/**
 * Shortest chain of imports from `fromAbs` to a file that imports a target `isTarget` accepts:
 * absolute paths from `fromAbs` to that file, or null when there is none.
 */
export function findChain(graph, fromAbs, isTarget) {
  if (!graph.has(fromAbs)) return null;
  const prev = new Map([[fromAbs, null]]);
  const queue = [fromAbs];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    const edges = graph.get(node) ?? [];
    if (edges.some((e) => isTarget(e.target))) {
      const chain = [];
      for (let n = node; n !== null; n = prev.get(n)) chain.unshift(n);
      return chain;
    }
    for (const e of edges) {
      const next = e.target.kind === "file" ? e.target.path : null;
      if (next && graph.has(next) && !prev.has(next)) {
        prev.set(next, node);
        queue.push(next);
      }
    }
  }
  return null;
}

