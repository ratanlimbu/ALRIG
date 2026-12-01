// Source shapes of one JS/TS file: calls, assignments, member reads, destructuring, comparisons,
// exports and import bindings. No dependencies; Node 22+.
//
// Without TypeScript, a token-level recogniser reads the file (lib/js-tokens.mjs). It is not a
// full parser: a construct it cannot fit into a shape is skipped, never reported as another shape.
//
// Conventions both paths follow (Task 3's TypeScript path must produce deep-equal Shapes):
// - Every list is in source order: by start position, where "start" is the construct's first
//   non-trivia token (comments and whitespace are trivia). Entries with the same start are ordered
//   by later end first, so an enclosing entry comes before the ones inside it.
// - `line` is the line of the construct's first token.
// - Parentheses, `as`, `satisfies` and the non-null `!` are transparent: `(e as Error).message` is `e.message`.
// - A call whose receiver is not an identifier path carries `receiver` (an Expr), and `callee` is
//   the member names after it: `/x/.test(s)` has callee ["test"], `res.status(1).json(b)` ["json"].
//   A call with no name at all (`f()()`, `(function () {})()`) is skipped.
// - `new X(...)` is a call to X. Dynamic `import()` and tagged templates are not calls.
// - A variable declaration with an initialiser (`const r = Router()`) is an `assigns` entry.
// - An identifier path starts at an identifier, `this` or `super`: `this.store.get` is ["this","store","get"].
// - `members` holds every `.name` (or `["name"]`) access on an identifier path, read or written.
//   A chain longer than 64 links collapses to `other`; its later links are not recorded.
// - `destructured` holds every object binding pattern (declarations, parameters, catch), with
//   its property names; a nested pattern is its own entry.
// - `idents` are token-based by definition: `identsOf(text)` of the Expr's source text. It keeps
//   every identifier-shaped token (property names, type names and contextual keywords included),
//   deduplicated, in source order, except `#private` names, the words in RESERVED and the words in
//   PRIMITIVE_TYPES (both listed below, exactly). Template substitutions are searched too.
// - An object with a spread, a computed key, a method or an accessor, and an array with a spread
//   or a hole, are `other`. So is an object or array with any item the recogniser cannot read.
// - A numeric object key is normalised as a number: `0x10` is "16", `1e3` is "1000".
// - JSX tags are not recognised. Their attributes are never read as assignments; code inside JSX
//   braces is still read.
// - `partial: true` is added at the top level when recognition stopped early (nesting deeper than
//   the limits, or an internal error). Shapes found up to that point are kept; later checks may
//   report UNVERIFIED for such a file. Without an early stop there is no `partial` key.
// - Shapes share Expr objects (an exported const's value is also its `assigns` value): treat them as read-only.

import { scanTokens, tokenize } from "./js-tokens.mjs";

/**
 * @typedef {{ kind: "string", value: string, line: number }
 *   | { kind: "template", quasis: string[], idents: string[], line: number }
 *   | { kind: "object", props: { key: string, value: Expr }[], line: number }
 *   | { kind: "array", items: Expr[], line: number }
 *   | { kind: "ident", path: string[], line: number }
 *   | { kind: "call", callee: string[], args: Expr[], receiver?: Expr, line: number }
 *   | { kind: "regex", source: string, line: number }
 *   | { kind: "other", idents: string[], line: number }} Expr
 * @typedef {{
 *   calls: { callee: string[], args: Expr[], receiver?: Expr, line: number }[],
 *   assigns: { target: string[], value: Expr, line: number }[],
 *   members: { object: string[], prop: string, line: number }[],
 *   destructured: { names: string[], line: number }[],
 *   compares: { left: Expr, op: string, right: Expr, line: number }[],
 *   exports: Map<string, Expr>,
 *   bindings: { local: string, imported: string, specifier: string, line: number }[] }} Shapes
 */

// Nesting limit, counted per statement list, expression, binary operand and unary operand.
const MAX_DEPTH = 1000;

// Words that never start an expression.
const NOT_PRIMARY = new Set([
  "break", "case", "catch", "const", "continue", "debugger", "default", "do", "else", "enum", "export", "extends",
  "finally", "for", "if", "in", "instanceof", "return", "switch", "throw", "try", "var", "while", "with",
]);
// Left out of `idents`: the ECMAScript reserved words of strict-mode code (literals included)...
export const RESERVED = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum",
  "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof",
  "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch",
  "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);
// ...and TypeScript's primitive type keywords.
export const PRIMITIVE_TYPES = new Set(["any", "bigint", "boolean", "never", "number", "object", "string", "symbol", "unknown"]);
const MAX_CHAIN = 64;
const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "**=", "<<=", ">>=", ">>>=", "&=", "|=", "^=", "&&=", "||=", "??="]);
const BINARY = new Map([
  ["??", 1], ["||", 2], ["&&", 3], ["|", 4], ["^", 5], ["&", 6], ["==", 7], ["!=", 7], ["===", 7], ["!==", 7],
  ["<", 8], [">", 8], ["<=", 8], [">=", 8], ["<<", 9], [">>", 9], [">>>", 9], ["+", 10], ["-", 10],
  ["*", 11], ["/", 11], ["%", 11], ["**", 12],
]);
const EQUALITY = new Set(["===", "==", "!==", "!="]);
const UNARY_PUNCT = new Set(["!", "~", "+", "-", "++", "--"]);
const UNARY_WORDS = new Set(["typeof", "void", "delete", "await"]);
const TYPE_PREFIX = new Set(["typeof", "keyof", "readonly", "unique", "infer", "asserts", "new", "abstract"]);
const ANGLE_OK = new Set([",", ".", "|", "&", "?", ":", "=>", "=", "...", "-", "?."]);
const PARAM_MODIFIERS = new Set(["public", "private", "protected", "readonly", "override"]);
const CLASS_MODIFIERS = new Set([
  "static", "public", "private", "protected", "readonly", "abstract", "override", "declare", "accessor", "async", "get", "set",
]);

const isP = (tok, v) => tok !== undefined && tok.type === "punct" && tok.value === v;
const isId = (tok, v) => tok !== undefined && tok.type === "ident" && tok.value === v;
const isOpen = (tok) => tok !== undefined && tok.type === "punct" && (tok.value === "(" || tok.value === "[" || tok.value === "{");
const isKeyStart = (tok) => tok !== undefined && (tok.type === "ident" || tok.type === "string" || tok.type === "number" || isP(tok, "[") || isP(tok, "*"));

/** The specifier of `require("m")`, or null. */
function requireOf(e) {
  return e && e.kind === "call" && !e.receiver && e.callee.length === 1 && e.callee[0] === "require" &&
    e.args.length === 1 && e.args[0].kind === "string" ? e.args[0].value : null;
}

/** Index of each bracket's partner, -1 when it has none. */
function matchBrackets(t) {
  const m = new Int32Array(t.length).fill(-1);
  const stack = [];
  for (let k = 0; k < t.length; k++) {
    const tk = t[k];
    if (tk.type !== "punct") continue;
    const v = tk.value;
    if (v === "(" || v === "[" || v === "{") stack.push(k);
    else if (v === ")" || v === "]" || v === "}") {
      const want = v === ")" ? "(" : v === "]" ? "[" : "{";
      let p = stack.length - 1;
      while (p >= 0 && p >= stack.length - 8 && t[stack[p]].value !== want) p--;
      if (p < 0 || t[stack[p]].value !== want) continue;
      m[stack[p]] = k;
      m[k] = stack[p];
      stack.length = p;
    }
  }
  return m;
}

/** Identifier names in tokens [s, e) (and in template substitutions), deduplicated, in order. */
function identsIn(t, s, e, cache) {
  const set = new Set();
  for (let k = s; k < e && k < t.length; k++) {
    const tk = t[k];
    if (tk.type === "ident") {
      if (tk.value[0] !== "#" && !RESERVED.has(tk.value) && !PRIMITIVE_TYPES.has(tk.value)) set.add(tk.value);
    } else if (tk.type === "template") { for (const x of templateIdents(tk, cache)) set.add(x); }
  }
  return [...set];
}

/**
 * The `idents` of a source text, by the rule in the header: every identifier-shaped token except
 * `#private` names, RESERVED and PRIMITIVE_TYPES, deduplicated, in source order. The TypeScript
 * path applies it to each node's source text.
 * @param {string} text
 * @returns {string[]}
 */
export function identsOf(text) {
  const tokens = tokenize(typeof text === "string" ? text : "");
  return identsIn(tokens, 0, tokens.length, new WeakMap());
}

/** An object key as written, with a numeric key normalised as a number (`0x10` is "16"). */
function keyOf(tok) {
  if (tok.type !== "number") return tok.value;
  const n = Number(tok.value.replace(/_/g, "").replace(/n$/, ""));
  return Number.isNaN(n) ? tok.value : String(n);
}

function templateIdents(tok, cache) {
  let ids = cache.get(tok);
  if (!ids) {
    const set = new Set();
    for (const ex of tok.exprs) for (const x of identsIn(ex, 0, ex.length, cache)) set.add(x);
    ids = [...set];
    cache.set(tok, ids);
  }
  return ids;
}

// An `other` Expr is built lazily: its idents are gathered only when it is stored in a shape.
const LAZY = Symbol("lazy");

class Recogniser {
  constructor(tokens, out, depth = 0) {
    this.t = tokens;
    this.out = out;
    this.m = matchBrackets(tokens);
    this.i = 0;
    this.lim = tokens.length;
    this.depth = depth;
  }

  close(k) {
    const c = this.m[k];
    return c >= 0 ? c : this.t.length;
  }

  record(kind, entry, s, e) {
    const t = this.t;
    this.out[kind].push({ entry, a: t[s].pos, b: t[Math.max(s, Math.min(e, t.length) - 1)].pos });
  }

  other(s, e) {
    return { [LAZY]: true, p: this, s, e: Math.max(e, s + 1), line: this.t[s].line, done: null, assign: null };
  }

  /** The stored form of an Expr: a lazy `other` gets its idents now. */
  mat(x) {
    if (!x || !x[LAZY]) return x;
    if (!x.done) x.done = { kind: "other", idents: identsIn(x.p.t, x.s, x.e, x.p.out.templateIdents), line: x.line };
    return x.done;
  }

  /** Shapes in tokens [s, e), read as statements. */
  statements(s, e, top) {
    const save = this.lim;
    this.lim = e;
    this.i = s;
    if (++this.depth > MAX_DEPTH) {
      this.out.partial = true;
      this.i = e;
    }
    while (this.i < e) {
      const start = this.i;
      const tk = this.t[start];
      if (isP(tk, "{")) {
        const c = this.close(start);
        this.statements(start + 1, Math.min(c, e), false);
        this.lim = e;
        this.i = c + 1;
        continue;
      }
      if (tk.type === "ident" && this.keyword(tk, top)) {
        this.lim = e;
        if (this.i === start) this.i++;
        continue;
      }
      const x = this.expression();
      if (x && top && x.assign) this.exportAssign(x.assign);
      if (this.i === start) this.i++;
    }
    this.depth--;
    this.lim = save;
  }

  scan(s, e) {
    const save = this.lim;
    this.statements(s, e, false);
    this.lim = save;
    this.i = Math.max(this.i, e);
  }

  /** From the token after an unfinished list item up to the next comma: scanned, then skipped. */
  recover(from, end) {
    const t = this.t;
    let j = from;
    while (j < end && !isP(t[j], ",")) j = isOpen(t[j]) ? this.close(j) + 1 : j + 1;
    j = Math.min(j, end);
    if (j > from) this.scan(from, j);
    this.lim = end;
    this.i = j;
  }

  /** A statement that starts with a keyword; false when the word starts an expression instead. */
  keyword(tk, top) {
    const t = this.t;
    const i = this.i;
    const next = i + 1 < this.lim ? t[i + 1] : undefined;
    const sameLine = next !== undefined && next.line === tk.line;
    switch (tk.value) {
      case "import":
        if (isP(next, "(") || isP(next, ".")) return false;
        this.importDecl();
        return true;
      case "export":
        this.exportDecl(top);
        return true;
      case "const":
        if (isId(next, "enum")) {
          this.i++;
          this.enumDecl(top);
          return true;
        }
        this.declaration("const", top, false);
        return true;
      case "var":
        this.declaration("var", top, false);
        return true;
      case "let":
        if (next && (next.type === "ident" || isP(next, "{") || isP(next, "["))) {
          this.declaration("let", top, false);
          return true;
        }
        return false;
      case "function":
        this.i++;
        this.functionRest();
        return true;
      case "async":
        if (!isId(next, "function") || !sameLine) return false;
        this.i += 2;
        this.functionRest();
        return true;
      case "class":
        this.i++;
        this.classRest();
        return true;
      case "abstract":
        if (!isId(next, "class")) return false;
        this.i += 2;
        this.classRest();
        return true;
      case "enum":
        if (next?.type !== "ident") return false;
        this.enumDecl(top);
        return true;
      case "interface":
        if (next?.type !== "ident" || !sameLine) return false;
        this.i++;
        while (this.i < this.lim && !isP(t[this.i], "{")) this.i = isP(t[this.i], "<") ? Math.max(this.angleEnd(this.i), this.i + 1) : this.i + 1;
        if (this.i < this.lim) this.i = this.close(this.i) + 1;
        return true;
      case "type":
        if (next?.type !== "ident" || !sameLine || !(isP(t[i + 2], "=") || isP(t[i + 2], "<"))) return false;
        this.i += 2;
        if (isP(t[this.i], "<")) this.i = Math.max(this.angleEnd(this.i), this.i + 1);
        if (isP(t[this.i], "=")) { this.i++; this.skipType(); }
        return true;
      case "declare":
        if (next?.type !== "ident" || !sameLine) return false;
        if (next.value === "module" || next.value === "namespace" || next.value === "global") {
          while (this.i < this.lim && !isP(t[this.i], "{") && !isP(t[this.i], ";")) this.i++;
          if (isP(t[this.i], "{")) this.i = this.close(this.i) + 1;
        } else this.i++;
        return true;
      case "namespace":
      case "module":
        if (!next || (next.type !== "ident" && next.type !== "string") || !sameLine) return false;
        this.i++;
        while (this.i < this.lim && (t[this.i].type === "ident" || t[this.i].type === "string" || isP(t[this.i], "."))) this.i++;
        return true;
      case "if":
      case "while":
      case "switch":
      case "with":
      case "for": {
        let j = i + 1;
        if (tk.value === "for" && isId(t[j], "await")) j++;
        this.i = j;
        if (isP(t[j], "(")) {
          const c = this.close(j);
          this.statements(j + 1, Math.min(c, this.lim), false);
          this.i = c + 1;
        }
        return true;
      }
      case "catch":
        this.i++;
        if (isP(next, "(")) {
          const c = this.close(i + 1);
          const save = this.lim;
          this.lim = Math.min(c, save);
          this.i = i + 2;
          this.pattern();
          if (isP(t[this.i], ":")) { this.i++; this.skipType(); }
          this.lim = save;
          this.i = c + 1;
        }
        return true;
      case "return":
      case "throw":
        this.i++;
        if (next && (sameLine || tk.value === "throw") && !isP(next, ";") && !isP(next, "}")) this.expression();
        return true;
      case "case":
        this.i++;
        this.expression();
        return true;
      case "else": case "do": case "try": case "finally": case "default": case "break": case "continue": case "debugger":
        this.i++;
        return true;
      default:
        return false;
    }
  }

  importDecl() {
    const t = this.t;
    this.i++;
    let typeOnly = false;
    const n1 = t[this.i + 1];
    if (isId(t[this.i], "type") && (isP(n1, "{") || isP(n1, "*") || (n1?.type === "ident" && !isId(n1, "from")))) {
      typeOnly = true;
      this.i++;
    }
    if (t[this.i]?.type === "string") {
      this.i++;
      this.skipAttributes();
      return;
    }
    const found = [];
    const first = t[this.i];
    if (first?.type === "ident" && this.i < this.lim) {
      if (isP(t[this.i + 1], "=")) {
        const at = this.i;
        this.i += 2;
        const spec = requireOf(this.mat(this.assign()));
        if (spec !== null && !typeOnly) this.record("bindings", { local: first.value, imported: "*", specifier: spec, line: first.line }, at, at + 1);
        return;
      }
      found.push({ local: first.value, imported: "default", at: this.i });
      this.i++;
      if (isP(t[this.i], ",")) this.i++;
    }
    if (isP(t[this.i], "*") && isId(t[this.i + 1], "as") && t[this.i + 2]?.type === "ident") {
      found.push({ local: t[this.i + 2].value, imported: "*", at: this.i + 2 });
      this.i += 3;
    } else if (isP(t[this.i], "{")) {
      const c = this.close(this.i);
      for (const sp of this.specifiers(this.i + 1, Math.min(c, this.lim))) found.push({ local: sp.alias, imported: sp.name, at: sp.aliasAt });
      this.i = c + 1;
    }
    if (!isId(t[this.i], "from") || t[this.i + 1]?.type !== "string") return;
    const specifier = t[this.i + 1].value;
    this.i += 2;
    this.skipAttributes();
    if (typeOnly) return;
    for (const f of found) this.record("bindings", { local: f.local, imported: f.imported, specifier, line: t[f.at].line }, f.at, f.at + 1);
  }

  /** `a`, `a as b`, `type a` items of an import or export list in [a, b); type-only items are left out. */
  specifiers(a, b) {
    const t = this.t;
    const out = [];
    let j = a;
    while (j < b) {
      if (isP(t[j], ",")) { j++; continue; }
      let typeOnly = false;
      if (isId(t[j], "type") && j + 1 < b && (t[j + 1].type === "ident" || t[j + 1].type === "string") && !isId(t[j + 1], "as")) {
        typeOnly = true;
        j++;
      }
      const name = t[j];
      if (name.type !== "ident" && name.type !== "string") { j++; continue; }
      let alias = name.value;
      let aliasAt = j;
      const nameAt = j;
      j++;
      if (isId(t[j], "as") && j + 1 < b && (t[j + 1].type === "ident" || t[j + 1].type === "string")) {
        alias = t[j + 1].value;
        aliasAt = j + 1;
        j += 2;
      }
      if (!typeOnly) out.push({ name: name.value, alias, nameAt, aliasAt });
    }
    return out;
  }

  skipAttributes() {
    const t = this.t;
    if ((isId(t[this.i], "with") || isId(t[this.i], "assert")) && isP(t[this.i + 1], "{")) this.i = this.close(this.i + 1) + 1;
  }

  exportDecl(top) {
    const t = this.t;
    this.i++;
    const tk = t[this.i];
    if (!tk || this.i >= this.lim) return;
    const n1 = t[this.i + 1];
    if (isId(tk, "default")) {
      this.i++;
      const nx = t[this.i];
      if (!nx) return;
      const decl = isId(nx, "function") || isId(nx, "class") || isId(nx, "interface") ||
        ((isId(nx, "async") && isId(t[this.i + 1], "function")) || (isId(nx, "abstract") && isId(t[this.i + 1], "class")));
      if (decl) return; // the statement loop reads the declaration; it has no Expr
      const v = this.assign();
      if (v && top) this.out.exports.set("default", this.mat(v));
      return;
    }
    if (isP(tk, "*")) {
      this.i++;
      if (isId(t[this.i], "as")) this.i += 2;
      if (isId(t[this.i], "from")) this.i += 2;
      this.skipAttributes();
      return;
    }
    if (isId(tk, "type") && isP(n1, "{")) {
      this.i = this.close(this.i + 1) + 1;
      if (isId(t[this.i], "from")) this.i += 2;
      return;
    }
    if (isP(tk, "{")) {
      const c = this.close(this.i);
      const specs = this.specifiers(this.i + 1, Math.min(c, this.lim));
      this.i = c + 1;
      if (isId(t[this.i], "from")) {
        this.i += 2;
        this.skipAttributes();
        return;
      }
      if (!top) return;
      for (const sp of specs) {
        this.out.exports.set(sp.alias, null);
        this.out.exportRefs.push({ local: sp.name, exported: sp.alias, line: t[sp.nameAt].line });
      }
      return;
    }
    if (isP(tk, "=")) {
      this.i++;
      this.assign();
      return;
    }
    if ((isId(tk, "const") && !isId(n1, "enum")) || isId(tk, "let") || isId(tk, "var")) this.declaration(tk.value, top, true);
    // Any other export (function, class, enum, declare, …) is read by the statement loop.
  }

  /** `module.exports = x`, `exports.N = x` and `module.exports.N = x` at the top level. */
  exportAssign({ target, value }) {
    const ex = this.out.exports;
    if (target.length === 2 && target[0] === "module" && target[1] === "exports") ex.set("default", value);
    else if (target.length === 2 && target[0] === "exports") ex.set(target[1], value);
    else if (target.length === 3 && target[0] === "module" && target[1] === "exports") ex.set(target[2], value);
  }

  declaration(kind, top, exported) {
    const t = this.t;
    this.i++;
    for (;;) {
      const ps = this.i;
      const pat = this.pattern();
      if (!pat) return;
      if (isP(t[this.i], "!")) this.i++;
      if (isP(t[this.i], ":")) { this.i++; this.skipType(); }
      if (isP(t[this.i], "=") && this.i < this.lim) {
        this.i++;
        const init = this.mat(this.assign());
        if (init) this.bind(pat, init, ps, kind, top, exported);
      }
      if (!isP(t[this.i], ",") || this.i >= this.lim) return;
      this.i++;
    }
  }

  bind(pat, init, ps, kind, top, exported) {
    const spec = requireOf(init);
    if (pat.kind === "ident") {
      this.record("assigns", { target: [pat.name], value: init, line: pat.line }, ps, this.i);
      if (top && kind === "const") this.out.topDecls.set(pat.name, init);
      if (exported && top) this.out.exports.set(pat.name, init);
      if (spec !== null) this.record("bindings", { local: pat.name, imported: "*", specifier: spec, line: pat.line }, ps, ps + 1);
    } else if (pat.kind === "object" && spec !== null) {
      for (const en of pat.entries) this.record("bindings", { local: en.local, imported: en.key, specifier: spec, line: en.line }, en.at, en.at + 1);
    }
  }

  /** A binding pattern: an identifier, or an object or array pattern (object ones are recorded). */
  pattern() {
    const t = this.t;
    const s = this.i;
    const tk = t[s];
    if (!tk || s >= this.lim) return null;
    if (tk.type === "ident" && !NOT_PRIMARY.has(tk.value)) {
      this.i++;
      return { kind: "ident", name: tk.value, line: tk.line };
    }
    if (!isP(tk, "{") && !isP(tk, "[")) return null;
    const c = this.close(s);
    const save = this.lim;
    const end = Math.min(c, save);
    this.lim = end;
    this.i = s + 1;
    const names = [];
    const entries = [];
    const object = tk.value === "{";
    while (this.i < end) {
      const k0 = this.i;
      const k = t[k0];
      if (isP(k, ",")) { this.i++; continue; }
      if (isP(k, "...")) {
        this.i++;
        this.pattern();
      } else if (!object) {
        this.pattern();
      } else {
        let key = null;
        if (k.type === "ident" || k.type === "string" || k.type === "number") {
          key = keyOf(k);
          this.i++;
        } else if (isP(k, "[")) {
          const cc = this.close(k0);
          this.scan(k0 + 1, Math.min(cc, end));
          this.lim = end;
          this.i = cc + 1;
        }
        if (isP(t[this.i], ":") && this.i < end) {
          this.i++;
          const at = this.i;
          const inner = this.pattern();
          if (key !== null && inner?.kind === "ident") entries.push({ key, local: inner.name, line: inner.line, at });
        } else if (key !== null && k.type === "ident") {
          entries.push({ key, local: key, line: k.line, at: k0 });
        }
        if (key !== null) names.push(key);
      }
      if (isP(t[this.i], "=") && this.i < end) { this.i++; this.assign(); }
      if (this.i < end && !isP(t[this.i], ",")) this.recover(this.i, end);
      if (this.i === k0) this.i++;
    }
    this.lim = save;
    this.i = c + 1;
    if (!object) return { kind: "array" };
    this.record("destructured", { names, line: tk.line }, s, this.i);
    return { kind: "object", entries, line: tk.line };
  }

  /** After `function` (or a method name): `*`, name, type parameters, parameters, return type, body. */
  functionRest() {
    const t = this.t;
    if (isP(t[this.i], "*")) this.i++;
    if (t[this.i]?.type === "ident" && this.i < this.lim) this.i++;
    if (isP(t[this.i], "<")) this.i = Math.max(this.angleEnd(this.i), this.i + 1);
    if (!isP(t[this.i], "(") || this.i >= this.lim) return;
    this.params(this.i);
    if (isP(t[this.i], ":")) { this.i++; this.skipType(); }
    if (isP(t[this.i], "{") && this.i < this.lim) this.body(this.i);
  }

  body(open) {
    const c = this.close(open);
    this.statements(open + 1, Math.min(c, this.lim), false);
    this.i = c + 1;
  }

  params(open) {
    const t = this.t;
    const c = this.close(open);
    const save = this.lim;
    const end = Math.min(c, save);
    this.lim = end;
    this.i = open + 1;
    while (this.i < end) {
      const k0 = this.i;
      const k = t[k0];
      if (isP(k, ",")) { this.i++; continue; }
      if (isP(k, "@")) {
        this.i++;
        this.postfix(false);
        continue;
      }
      const n1 = t[k0 + 1];
      if (k.type === "ident" && PARAM_MODIFIERS.has(k.value) && k0 + 1 < end && (n1.type === "ident" || isP(n1, "{") || isP(n1, "["))) {
        this.i++;
        continue;
      }
      if (isP(k, "...")) this.i++;
      this.pattern();
      if (isP(t[this.i], "?")) this.i++;
      if (isP(t[this.i], ":") && this.i < end) { this.i++; this.skipType(); }
      if (isP(t[this.i], "=") && this.i < end) { this.i++; this.assign(); }
      if (this.i < end && !isP(t[this.i], ",")) this.recover(this.i, end);
      if (this.i === k0) this.i++;
    }
    this.lim = save;
    this.i = c + 1;
  }

  /** After `class`: name, type parameters, heritage, body. */
  classRest() {
    const t = this.t;
    if (t[this.i]?.type === "ident" && !isId(t[this.i], "extends") && !isId(t[this.i], "implements")) this.i++;
    if (isP(t[this.i], "<")) this.i = Math.max(this.angleEnd(this.i), this.i + 1);
    if (isId(t[this.i], "extends")) {
      this.i++;
      this.postfix(false);
      if (isP(t[this.i], "<")) this.i = Math.max(this.angleEnd(this.i), this.i + 1);
    }
    if (isId(t[this.i], "implements")) {
      while (this.i < this.lim && !isP(t[this.i], "{")) this.i = isP(t[this.i], "<") ? Math.max(this.angleEnd(this.i), this.i + 1) : this.i + 1;
    }
    if (isP(t[this.i], "{") && this.i < this.lim) this.classBody(this.i);
  }

  classBody(open) {
    const t = this.t;
    const c = this.close(open);
    const save = this.lim;
    const end = Math.min(c, save);
    this.lim = end;
    this.i = open + 1;
    while (this.i < end) {
      const k0 = this.i;
      const tk = t[k0];
      if (isP(tk, ";") || isP(tk, ",")) { this.i++; continue; }
      if (isP(tk, "@")) {
        this.i++;
        this.postfix(false);
        continue;
      }
      if (isId(tk, "static") && isP(t[k0 + 1], "{")) {
        this.body(k0 + 1);
        this.lim = end;
        continue;
      }
      if (tk.type === "ident" && CLASS_MODIFIERS.has(tk.value) && k0 + 1 < end && isKeyStart(t[k0 + 1])) {
        this.i++;
        continue;
      }
      if (isP(tk, "*")) { this.i++; continue; }
      if (tk.type === "ident" || tk.type === "string" || tk.type === "number") this.i++;
      else if (isP(tk, "[")) {
        const cc = this.close(k0);
        this.scan(k0 + 1, Math.min(cc, end));
        this.lim = end;
        this.i = cc + 1;
      } else { this.i++; continue; }
      if (isP(t[this.i], "?") || isP(t[this.i], "!")) this.i++;
      if ((isP(t[this.i], "(") || isP(t[this.i], "<")) && this.i < end) {
        this.functionRest();
        this.lim = end;
        continue;
      }
      if (isP(t[this.i], ":") && this.i < end) { this.i++; this.skipType(); }
      if (isP(t[this.i], "=") && this.i < end) { this.i++; this.assign(); }
      if (this.i === k0) this.i++;
    }
    this.lim = save;
    this.i = c + 1;
  }

  enumDecl(top) {
    const t = this.t;
    this.i++;
    const name = t[this.i];
    if (name?.type !== "ident") return;
    this.i++;
    if (!isP(t[this.i], "{")) return;
    const s = this.i;
    const c = this.close(s);
    const save = this.lim;
    const end = Math.min(c, save);
    this.lim = end;
    this.i = s + 1;
    const props = [];
    while (this.i < end) {
      const k0 = this.i;
      const kt = t[k0];
      if (isP(kt, ",")) { this.i++; continue; }
      if (kt.type === "ident" || kt.type === "string") {
        this.i++;
        let value = { kind: "other", idents: [], line: kt.line };
        if (isP(t[this.i], "=") && this.i < end) { this.i++; value = this.mat(this.assign()); }
        if (value) props.push({ key: kt.value, value });
      }
      if (this.i < end && !isP(t[this.i], ",")) this.recover(this.i, end);
      if (this.i === k0) this.i++;
    }
    this.lim = save;
    this.i = c + 1;
    if (!top) return;
    const obj = { kind: "object", props, line: t[s].line };
    this.out.topDecls.set(name.value, obj);
    this.out.exports.set(name.value, obj);
  }

  /** Index after the `>` closing the type argument list at `k`, or -1 when it is not one. */
  angleEnd(k) {
    const t = this.t;
    let depth = 0;
    for (let j = k, steps = 0; j < this.lim && steps < 256; j++, steps++) {
      const tk = t[j];
      if (tk.type === "punct") {
        const v = tk.value;
        if (v === "<") depth++;
        else if (v === ">") depth--;
        else if (v === ">>") depth -= 2;
        else if (v === ">>>") depth -= 3;
        else if (v === "(" || v === "[" || v === "{") j = this.close(j);
        else if (v === "/" && depth === 1 && isP(t[j + 1], ">")) { /* the slash of a self-closing JSX tag */ }
        else if (!ANGLE_OK.has(v)) return -1;
        if (depth <= 0) return depth === 0 ? j + 1 : -1;
      } else if (tk.type === "regex") return -1;
    }
    return -1;
  }

  /** Index after the `>` ending the tag that opens at `k`, or, failing that, the start of the next line. */
  tagEnd(k) {
    const t = this.t;
    for (let j = k + 1, steps = 0; j < this.lim && steps < 256; j++, steps++) {
      if (isP(t[j], ">")) return j + 1;
      if (isOpen(t[j])) j = this.close(j);
    }
    let j = k + 1;
    while (j < this.lim && t[j].line === t[k].line) j++;
    return Math.min(j, this.lim);
  }

  /** Whether the `<` at `k`, where an operator could stand, opens a JSX tag instead: `</x>`, `<>`, or a tag with an attribute or a closing `/`. */
  jsxAhead(k) {
    const t = this.t;
    const n1 = t[k + 1];
    if (isP(n1, "/") || isP(n1, ">")) return true;
    if (n1?.type !== "ident") return false;
    const a = this.angleEnd(k);
    for (let j = k + 2; j > 0 && j < a - 1; j++) {
      if (isOpen(t[j])) j = this.close(j);
      else if (isP(t[j], "=") || isP(t[j], "/")) return true;
    }
    return false;
  }

  /** Skips one type annotation, stopping before the first token that cannot continue it. */
  skipType() {
    const t = this.t;
    let expectAtom = true;
    let parenAtom = false;
    let sawExtends = false;
    while (this.i < this.lim) {
      const tk = t[this.i];
      const v = tk.value;
      if (expectAtom) {
        if (tk.type === "punct") {
          if (v === "(" || v === "[" || v === "{") {
            parenAtom = v === "(";
            this.i = this.close(this.i) + 1;
            expectAtom = false;
          } else if (v === "|" || v === "&" || v === "-" || v === "...") this.i++;
          else if (v === "<") {
            const a = this.angleEnd(this.i);
            if (a < 0) return;
            this.i = a;
          } else return;
        } else {
          this.i++;
          if (!(tk.type === "ident" && TYPE_PREFIX.has(v))) { expectAtom = false; parenAtom = false; }
        }
        continue;
      }
      if (tk.type === "punct") {
        if (v === ".") {
          this.i++;
          expectAtom = true;
        } else if (v === "<") {
          const a = this.angleEnd(this.i);
          if (a < 0) return;
          this.i = a;
        } else if (v === "[") this.i = this.close(this.i) + 1;
        else if (v === "|" || v === "&" || (v === "=>" && parenAtom) || (sawExtends && (v === "?" || v === ":"))) {
          this.i++;
          expectAtom = true;
        } else return;
        continue;
      }
      if (tk.type === "ident" && (v === "is" || v === "extends")) {
        if (v === "extends") sawExtends = true;
        this.i++;
        expectAtom = true;
        continue;
      }
      return;
    }
  }

  // ---------------------------------------------------------------- expressions

  expression() {
    const s = this.i;
    const x = this.assign();
    if (!x) return null;
    if (!(this.i < this.lim && isP(this.t[this.i], ","))) return x;
    while (this.i < this.lim && isP(this.t[this.i], ",")) { this.i++; if (!this.assign()) break; }
    return this.other(s, this.i);
  }

  assign() {
    const s = this.i;
    if (s >= this.lim) return null;
    if (this.depth >= MAX_DEPTH) return this.tooDeep(s);
    this.depth++;
    const x = this.assignInner(s);
    this.depth--;
    return x;
  }

  /** Past the nesting limit: skip one token (or bracket group), record nothing, mark the result partial. */
  tooDeep(s) {
    this.out.partial = true;
    this.i = isOpen(this.t[s]) ? Math.min(this.close(s) + 1, this.lim) : s + 1;
    return this.other(s, this.i);
  }

  assignInner(s) {
    const t = this.t;
    const tk = t[s];
    if (this.arrow()) return this.other(s, this.i);
    if (isId(tk, "yield")) {
      this.i++;
      const nx = t[this.i];
      if (nx && this.i < this.lim && nx.line === tk.line && !isP(nx, ")") && !isP(nx, "]") && !isP(nx, "}") && !isP(nx, ",") && !isP(nx, ";")) this.assign();
      return this.other(s, this.i);
    }
    const left = this.conditional();
    if (!left) return null;
    const op = t[this.i];
    if (this.i < this.lim && op.type === "punct" && ASSIGN_OPS.has(op.value)) {
      this.i++;
      const right = this.assign();
      const x = this.other(s, this.i);
      if (op.value === "=" && left.kind === "ident" && right) {
        const value = this.mat(right);
        this.record("assigns", { target: left.path, value, line: left.line }, s, this.i);
        x.assign = { target: left.path, value };
      }
      return x;
    }
    return left;
  }

  /** An arrow function at the cursor, read whole; false (cursor unmoved) when there is none. */
  arrow() {
    const t = this.t;
    let j = this.i;
    const n1 = t[j + 1];
    if (isId(t[j], "async") && n1 && j + 1 < this.lim && n1.line === t[j].line && (n1.type === "ident" || isP(n1, "(") || isP(n1, "<"))) j++;
    let bodyAt;
    if (t[j]?.type === "ident" && !NOT_PRIMARY.has(t[j].value) && isP(t[j + 1], "=>")) {
      bodyAt = j + 2;
    } else {
      if (isP(t[j], "<")) { j = this.angleEnd(j); if (j < 0) return false; }
      if (!isP(t[j], "(")) return false;
      const c = this.close(j);
      if (c + 1 >= this.lim) return false;
      if (isP(t[c + 1], "=>")) bodyAt = c + 2;
      else if (isP(t[c + 1], ":")) {
        const save = this.i;
        this.i = c + 2;
        this.skipType();
        const after = this.i;
        this.i = save;
        if (!isP(t[after], "=>") || after >= this.lim) return false;
        bodyAt = after + 1;
      } else return false;
      this.params(j);
    }
    this.i = bodyAt;
    if (isP(t[bodyAt], "{") && bodyAt < this.lim) this.body(bodyAt);
    else this.assign();
    return true;
  }

  conditional() {
    const s = this.i;
    const c = this.binary(0);
    if (!c) return null;
    if (this.i < this.lim && isP(this.t[this.i], "?")) {
      this.i++;
      this.assign();
      if (this.i < this.lim && isP(this.t[this.i], ":")) { this.i++; this.assign(); }
      return this.other(s, this.i);
    }
    return c;
  }

  binary(minPrec) {
    if (this.i >= this.lim) return null;
    if (this.depth >= MAX_DEPTH) return this.tooDeep(this.i);
    this.depth++;
    const x = this.binaryInner(minPrec);
    this.depth--;
    return x;
  }

  binaryInner(minPrec) {
    const t = this.t;
    const s = this.i;
    const left = this.unary();
    if (!left) return null;
    let combined = false;
    while (this.i < this.lim) {
      const tk = t[this.i];
      let prec = 0;
      if (tk.type === "punct") prec = BINARY.get(tk.value) ?? 0;
      else if (tk.type === "ident") {
        if (tk.value === "instanceof" || tk.value === "in") prec = 8;
        else if ((tk.value === "as" || tk.value === "satisfies") && minPrec < 8) {
          this.i++;
          this.skipType();
          continue;
        }
      }
      if (prec <= minPrec || (tk.value === "<" && this.jsxAhead(this.i))) break;
      const opAt = this.i;
      const op = tk.value;
      this.i++;
      const right = this.binary(op === "**" ? prec - 1 : prec);
      if (right && EQUALITY.has(op)) {
        const l = combined ? this.other(s, opAt) : left;
        this.record("compares", { left: this.mat(l), op, right: this.mat(right), line: t[s].line }, s, this.i);
      }
      combined = true;
      if (!right) break;
    }
    return combined ? this.other(s, this.i) : left;
  }

  unary() {
    if (this.i >= this.lim) return null;
    if (this.depth >= MAX_DEPTH) return this.tooDeep(this.i);
    this.depth++;
    const x = this.unaryInner();
    this.depth--;
    return x;
  }

  unaryInner() {
    const t = this.t;
    const s = this.i;
    const tk = t[s];
    if ((tk.type === "punct" && UNARY_PUNCT.has(tk.value)) || (tk.type === "ident" && UNARY_WORDS.has(tk.value))) {
      this.i++;
      this.unary();
      return this.other(s, this.i);
    }
    if (isP(tk, "<")) {
      const n1 = t[s + 1];
      // `</x>` or `</>` closes a JSX element: nothing in it is code.
      if (isP(n1, "/")) {
        this.i = this.tagEnd(s);
        return this.other(s, this.i);
      }
      // `<T>x`; in JSX, `<a b={…} />`, whose braces hold code. Attributes are never read as statements.
      const a = this.angleEnd(s);
      if (a > 0 && a <= this.lim) {
        for (let k = s + 1; k < a; k++) {
          if (!isP(t[k], "{")) continue;
          const c = this.close(k);
          this.scan(k + 1, Math.min(c, a));
          k = c;
        }
        this.i = a;
        return this.unary() ?? this.other(s, this.i);
      }
      // A tag the angle reader cannot follow: skipped whole, recording nothing.
      if (n1?.type === "ident") {
        this.i = this.tagEnd(s);
        return this.other(s, this.i);
      }
      return null;
    }
    return this.postfix(false);
  }

  /** A primary expression and its member, call and non-null suffixes. */
  postfix(noCall) {
    const t = this.t;
    const s = this.i;
    const e = this.primary();
    if (!e) return null;
    const line = t[s].line;
    let path = e.kind === "ident" ? e.path.slice() : null;
    let base = path ? null : e;
    let tail = [];
    const collapse = () => {
      base = this.other(s, this.i);
      path = null;
      tail = [];
    };
    const member = (name) => {
      if ((path ? path.length : tail.length) >= MAX_CHAIN) collapse();
      if (path) {
        this.record("members", { object: path.slice(), prop: name, line }, s, this.i);
        path.push(name);
      } else tail.push(name);
    };
    while (this.i < this.lim) {
      const k = this.i;
      const tk = t[k];
      if (tk.type === "template") {
        if (noCall) break;
        this.i++;
        this.template(tk);
        collapse();
        continue;
      }
      if (tk.type !== "punct") break;
      const v = tk.value;
      if (v === "." || v === "?.") {
        const nx = t[k + 1];
        if (nx && k + 1 < this.lim && nx.type === "ident") {
          this.i = k + 2;
          member(nx.value);
          continue;
        }
        if (v === "?." && (isP(nx, "(") || isP(nx, "["))) { this.i = k + 1; continue; }
        break;
      }
      if (v === "[") {
        const c = this.close(k);
        if (c === k + 2 && t[k + 1].type === "string") {
          this.i = c + 1;
          member(t[k + 1].value);
          continue;
        }
        this.scan(k + 1, Math.min(c, this.lim));
        this.i = c + 1;
        collapse();
        continue;
      }
      if (v === "(") {
        if (noCall) break;
        const args = this.args(k);
        const callee = path ?? (tail.length ? tail : null);
        if (callee) {
          const call = { kind: "call", callee: callee.slice(), args, line };
          const entry = { callee: call.callee, args, line };
          if (!path) { call.receiver = this.mat(base); entry.receiver = call.receiver; }
          this.record("calls", entry, s, this.i);
          base = call;
          path = null;
          tail = [];
        } else collapse();
        continue;
      }
      if (v === "<" && !noCall && (path || tail.length)) {
        const a = this.angleEnd(k);
        if (a > 0 && a < this.lim && (isP(t[a], "(") || t[a].type === "template")) { this.i = a; continue; }
        break;
      }
      if (v === "!" && t[k - 1].line === tk.line) { this.i++; continue; }
      if ((v === "++" || v === "--") && t[k - 1].line === tk.line) { this.i++; collapse(); }
      break;
    }
    if (path) return { kind: "ident", path, line };
    if (tail.length) return this.other(s, this.i);
    return base;
  }

  args(open) {
    const t = this.t;
    const c = this.close(open);
    const save = this.lim;
    const end = Math.min(c, save);
    this.lim = end;
    this.i = open + 1;
    const list = [];
    while (this.i < end) {
      const k0 = this.i;
      if (isP(t[k0], ",")) { this.i++; continue; }
      let a;
      if (isP(t[k0], "...")) {
        this.i++;
        this.assign();
        a = this.other(k0, this.i);
      } else a = this.assign();
      if (this.i < end && !isP(t[this.i], ",")) { this.recover(this.i, end); a = this.other(k0, this.i); }
      if (a) list.push(this.mat(a));
      if (this.i === k0) this.i++;
    }
    this.lim = save;
    this.i = c + 1;
    return list;
  }

  primary() {
    const t = this.t;
    const s = this.i;
    const tk = t[s];
    if (!tk || s >= this.lim) return null;
    switch (tk.type) {
      case "string":
        this.i++;
        return { kind: "string", value: tk.value, line: tk.line };
      case "regex":
        this.i++;
        return { kind: "regex", source: tk.value, line: tk.line };
      case "number":
        this.i++;
        return this.other(s, this.i);
      case "template":
        this.i++;
        return this.template(tk);
      case "ident":
        return this.word(tk, s);
    }
    if (tk.value === "(") {
      const c = this.close(s);
      const save = this.lim;
      const end = Math.min(c, save);
      this.lim = end;
      this.i = s + 1;
      let inner = this.expression();
      if (this.i < end) { this.scan(this.i, end); inner = null; }
      this.lim = save;
      this.i = c + 1;
      return inner ?? this.other(s, this.i);
    }
    if (tk.value === "[") return this.arrayLit(s);
    if (tk.value === "{") return this.objectLit(s);
    return null;
  }

  word(tk, s) {
    const t = this.t;
    const v = tk.value;
    if (v === "function" || (v === "async" && isId(t[s + 1], "function") && t[s + 1].line === tk.line)) {
      this.i = v === "async" ? s + 2 : s + 1;
      this.functionRest();
      return this.other(s, this.i);
    }
    if (v === "class") {
      this.i++;
      this.classRest();
      return this.other(s, this.i);
    }
    if (v === "new") return this.newExpr(s);
    if (v === "import") {
      this.i++;
      if (isP(t[this.i], "(") && this.i < this.lim) this.args(this.i);
      else if (isP(t[this.i], ".") && t[this.i + 1]?.type === "ident") this.i += 2;
      return this.other(s, this.i);
    }
    if (v === "this" || v === "super") {
      this.i++;
      return { kind: "ident", path: [v], line: tk.line };
    }
    if (v === "true" || v === "false" || v === "null") { this.i++; return this.other(s, this.i); }
    if (NOT_PRIMARY.has(v) || v[0] === "#") return null;
    this.i++;
    return { kind: "ident", path: [v], line: tk.line };
  }

  newExpr(s) {
    const t = this.t;
    this.i = s + 1;
    if (isP(t[this.i], ".")) { this.i = Math.min(this.i + 2, this.lim); return this.other(s, this.i); }
    const target = this.postfix(true);
    if (!target) return this.other(s, this.i);
    if (isP(t[this.i], "<")) { const a = this.angleEnd(this.i); if (a > 0 && isP(t[a], "(")) this.i = a; }
    const args = isP(t[this.i], "(") && this.i < this.lim ? this.args(this.i) : [];
    if (target.kind !== "ident") return this.other(s, this.i);
    const call = { kind: "call", callee: target.path.slice(), args, line: t[s].line };
    this.record("calls", { callee: call.callee, args, line: call.line }, s, this.i);
    return call;
  }

  template(tok) {
    for (const ex of tok.exprs) {
      if (!ex.length) continue;
      const sub = new Recogniser(ex, this.out, this.depth);
      sub.expression();
      if (sub.i < ex.length) sub.statements(sub.i, ex.length, false);
    }
    return { kind: "template", quasis: tok.quasis.slice(), idents: templateIdents(tok, this.out.templateIdents).slice(), line: tok.line };
  }

  arrayLit(s) {
    const t = this.t;
    const c = this.close(s);
    const save = this.lim;
    const end = Math.min(c, save);
    this.lim = end;
    this.i = s + 1;
    const items = [];
    let ok = true;
    let expectItem = true;
    while (this.i < end) {
      const k0 = this.i;
      if (isP(t[k0], ",")) {
        if (expectItem) ok = false;
        expectItem = true;
        this.i++;
        continue;
      }
      expectItem = false;
      if (isP(t[k0], "...")) {
        ok = false;
        this.i++;
        this.assign();
      } else {
        const x = this.assign();
        if (x) items.push(this.mat(x));
        else ok = false;
      }
      if (this.i < end && !isP(t[this.i], ",")) { ok = false; this.recover(this.i, end); }
      if (this.i === k0) { ok = false; this.i++; }
    }
    this.lim = save;
    this.i = c + 1;
    return ok ? { kind: "array", items, line: t[s].line } : this.other(s, this.i);
  }

  objectLit(s) {
    const t = this.t;
    const c = this.close(s);
    const save = this.lim;
    const end = Math.min(c, save);
    this.lim = end;
    this.i = s + 1;
    const props = [];
    let ok = true;
    while (this.i < end) {
      const k0 = this.i;
      if (isP(t[k0], ",")) { this.i++; continue; }
      if (isP(t[k0], "...")) {
        ok = false;
        this.i++;
        this.assign();
      } else {
        let method = false;
        while (this.i + 1 < end) {
          const m = t[this.i];
          if (isP(m, "*") || ((isId(m, "async") || isId(m, "get") || isId(m, "set")) && isKeyStart(t[this.i + 1]))) {
            method = true;
            this.i++;
          } else break;
        }
        const kt = t[this.i];
        let key = null;
        if (kt.type === "ident" || kt.type === "string" || kt.type === "number") {
          key = keyOf(kt);
          this.i++;
        } else if (isP(kt, "[")) {
          const cc = this.close(this.i);
          this.scan(this.i + 1, Math.min(cc, end));
          this.lim = end;
          this.i = cc + 1;
          ok = false;
        }
        const nx = t[this.i];
        const more = this.i < end;
        const after = isP(nx, "(") ? t[this.close(this.i) + 1] : undefined;
        if (more && isP(nx, "(") && !isP(after, "{") && !isP(after, ":")) {
          // `{ f(x) }` with no body is not a method (JSX `{f(x)}`): read it as code instead.
          ok = false;
          this.recover(k0, end);
        } else if (more && (isP(nx, "(") || isP(nx, "<"))) {
          ok = false;
          this.functionRest();
          this.lim = end;
        } else if (more && isP(nx, ":") && !method) {
          this.i++;
          const v = this.assign();
          if (v && key !== null) props.push({ key, value: this.mat(v) });
          else ok = false;
        } else if (more && isP(nx, "=")) {
          ok = false;
          this.i++;
          this.assign();
        } else if (key !== null && kt.type === "ident" && !method && (!more || isP(nx, ","))) {
          props.push({ key, value: { kind: "ident", path: [key], line: kt.line } });
        } else {
          // Not a property (JSX `{a.b}`, or unknown syntax): read it as code; nothing was recorded since k0.
          ok = false;
          if (key !== null) this.recover(k0, end);
        }
      }
      if (this.i < end && !isP(t[this.i], ",")) { ok = false; this.recover(this.i, end); }
      if (this.i === k0) { ok = false; this.i++; }
    }
    this.lim = save;
    this.i = c + 1;
    return ok ? { kind: "object", props, line: t[s].line } : this.other(s, this.i);
  }
}

const inOrder = (list) => list.sort((x, y) => x.a - y.a || y.b - x.b).map((x) => x.entry);

/**
 * Shapes of one JS/TS source text. `ts` is the repository's TypeScript module, or null for the
 * token-level recogniser. A construct the recogniser cannot fit into a shape is left out.
 * @param {string} text
 * @param {object | null} [ts]
 * @returns {Shapes}
 */
export function shapesOf(text, ts = null) {
  void ts; // Until the TypeScript path exists, every source goes through the recogniser.
  const out = {
    calls: [], assigns: [], members: [], destructured: [], compares: [], bindings: [],
    exports: new Map(), exportRefs: [], topDecls: new Map(), templateIdents: new WeakMap(),
  };
  try {
    const { tokens, partial } = scanTokens(typeof text === "string" ? text : "", true);
    if (partial) out.partial = true;
    new Recogniser(tokens, out).statements(0, tokens.length, true);
  } catch {
    // Malformed or pathological input: keep what was recognised before the failure.
    out.partial = true;
  }
  for (const ref of out.exportRefs) {
    out.exports.set(ref.exported, out.topDecls.get(ref.local) ?? { kind: "ident", path: [ref.local], line: ref.line });
  }
  for (const [k, v] of out.exports) if (v === null) out.exports.delete(k);
  return {
    calls: inOrder(out.calls),
    assigns: inOrder(out.assigns),
    members: inOrder(out.members),
    destructured: inOrder(out.destructured),
    compares: inOrder(out.compares),
    exports: out.exports,
    bindings: inOrder(out.bindings),
    ...(out.partial ? { partial: true } : {}),
  };
}
