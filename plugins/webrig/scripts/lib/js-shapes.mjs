// Source shapes of one JS/TS file: calls, assignments, member reads, destructuring, comparisons,
// exports and import bindings. No dependencies; Node 22+.
//
// Without TypeScript, a token-level recogniser reads the file (lib/js-recogniser.mjs, over the
// tokens of lib/js-tokens.mjs). It is not a full parser: a construct it cannot fit into a shape is
// skipped, never reported as another shape.
//
// With TypeScript (`shapesOf(text, ts)`), the file is parsed by `ts.createSourceFile` as TSX, and
// the AST is walked by the conventions below, so both paths give deep-equal Shapes except where
// "Where the paths differ" says. The recogniser reads the file instead when TypeScript throws,
// when the file does not parse as TSX without errors (a `.ts` file with `<T>x` assertions or
// `<T>(x) => …` generic arrows, or an octal escape), and when the recogniser itself stops early on
// it (`partial`); the result is then exactly the recogniser's.
//
// Conventions both paths follow:
// - Every list is in source order: by start position, where "start" is the construct's first
//   non-trivia token (comments and whitespace are trivia). Entries with the same start are ordered
//   by later end first, so an enclosing entry comes before the ones inside it.
// - `line` is the line of the construct's first token. Lines break at `\n`, `\r\n` and `\r` only.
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
//   A binary expression's source text takes in an `as T` or `satisfies T` right after it:
//   `a + b as T` has idents ["a", "b", "T"]; `x as T` is still the ident `x`.
// - String values and template quasis are cooked by the tokenizer's rules (lib/js-tokens.mjs).
// - An object with a spread, a computed key, a method or an accessor, and an array with a spread
//   or a hole, are `other`. So is an object or array with any item the recogniser cannot read.
// - A numeric object key is normalised as a number: `0x10` is "16", `1e3` is "1000".
// - A JSX element or fragment is one `other` over the whole element, tags included. JSX text is
//   never code, attributes are never assignments, and the code in each brace pair is read as an
//   expression. Conditions (`if (…)`, `while (…)`, `switch (…)`) are read as expressions too.
// - `partial: true` is added at the top level when recognition stopped early (nesting deeper than
//   the limits, or an internal error). Shapes found up to that point are kept; later checks may
//   report UNVERIFIED for such a file. Without an early stop there is no `partial` key.
// - Shapes share Expr objects (an exported const's value is also its `assigns` value): treat them as read-only.
//
// Where the paths differ (the TypeScript path's reading is the correct one):
// - JSX text that the tokenizer takes for code: `//` or `/*` (as in a link text `https://…`) hides
//   the rest of its line, and a backtick opens a template. When this hides the closing tag of the
//   outermost element, the recogniser reads that element as a `<T>x` assertion instead, and the
//   shapes around it can differ. (A lost closing tag inside an element is recovered.)
// - A JSX tag the recogniser cannot follow (more than 256 tokens outside its braces, or
//   punctuation a type cannot hold) is skipped whole by the recogniser, braces included.
// - A construct the recogniser misreads (its readers are heuristic: unusual type annotations, ASI
//   corner cases) can give it other shapes. None was found over 1,600 real files at Task 3.
// - An internal error of the recogniser sets `partial` on its path only.

import { tokenize, scanTokens } from "./js-tokens.mjs";
import { Recogniser, keyOf, requireOf } from "./js-recogniser.mjs";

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

// Left out of `idents`: the ECMAScript reserved words of strict-mode code (literals included)...
export const RESERVED = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum",
  "export", "extends", "false", "finally", "for", "function", "if", "implements", "import", "in", "instanceof",
  "interface", "let", "new", "null", "package", "private", "protected", "public", "return", "static", "super", "switch",
  "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
]);
// ...and TypeScript's primitive type keywords.
export const PRIMITIVE_TYPES = new Set(["any", "bigint", "boolean", "never", "number", "object", "string", "symbol", "unknown"]);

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

const inOrder = (list) => list.sort((x, y) => x.a - y.a || y.b - x.b).map((x) => x.entry);

/** The collector both paths fill; each entry carries its range (a, b) for ordering. */
function newOut() {
  return {
    calls: [], assigns: [], members: [], destructured: [], compares: [], bindings: [],
    exports: new Map(), exportRefs: [], topDecls: new Map(),
  };
}

function finish(out) {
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

function recognise(text) {
  const out = newOut();
  const cache = new WeakMap();
  out.identsIn = (t, s, e) => identsIn(t, s, e, cache);
  out.templateIdentsOf = (tok) => templateIdents(tok, cache);
  try {
    const { tokens, partial } = scanTokens(typeof text === "string" ? text : "", true);
    if (partial) out.partial = true;
    new Recogniser(tokens, out).statements(0, tokens.length, true);
  } catch {
    // Malformed or pathological input: keep what was recognised before the failure.
    out.partial = true;
  }
  return finish(out);
}

/**
 * Shapes of one JS/TS source text. `ts` is the repository's TypeScript module, or null for the
 * token-level recogniser. A construct the recogniser cannot fit into a shape is left out.
 * @param {string} text
 * @param {object | null} [ts]
 * @returns {Shapes}
 */
export function shapesOf(text, ts = null) {
  return (ts ? shapesOfTypeScript(text, ts) : null) ?? recognise(text);
}

// ---------------------------------------------------------------- the TypeScript path

// Past this nesting depth of the walk, the recogniser reads the file too, and when it stops early
// its result is used. Its limit (1000) takes far more than 64 levels of AST nesting to reach.
const TS_DEEP = 64;
const MAX_CHAIN_TS = 64;
const TS_LAZY = Symbol("lazy");

/**
 * Shapes by the TypeScript AST, or null when the TypeScript path does not apply and shapesOf
 * uses the recogniser: TypeScript threw, the source does not parse as TSX without errors, or the
 * recogniser stops early on it. Uses `ts.createSourceFile` and node kinds only.
 * @param {string} text
 * @param {object} ts
 * @returns {Shapes | null}
 */
export function shapesOfTypeScript(text, ts) {
  try {
    if (!ts || typeof ts.createSourceFile !== "function") return null;
    const src = (typeof text === "string" ? text : "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const sf = ts.createSourceFile("source.tsx", src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    if (hasParseError(ts, sf)) return null;
    const out = newOut();
    const w = new TsWalker(ts, sf, src, out);
    w.statements(sf.statements, true);
    if (w.maxDepth > TS_DEEP && recognise(text).partial) return null;
    return finish(out);
  } catch {
    return null;
  }
}

/** Whether the parser flagged any node with an error (checked without recursion). */
function hasParseError(ts, sf) {
  const flag = ts.NodeFlags.ThisNodeHasError;
  const stack = [sf];
  const push = (n) => { stack.push(n); };
  const pushAll = (list) => { for (const n of list) stack.push(n); };
  while (stack.length) {
    const n = stack.pop();
    if (n.flags & flag) return true;
    ts.forEachChild(n, push, pushAll);
  }
  return false;
}

const EQUALITY_KINDS = ["EqualsEqualsEqualsToken", "EqualsEqualsToken", "ExclamationEqualsEqualsToken", "ExclamationEqualsToken"];

/** Walks a TypeScript AST and records what the recogniser records, by the rules in the header. */
class TsWalker {
  constructor(ts, sf, src, out) {
    this.ts = ts;
    this.K = ts.SyntaxKind;
    this.sf = sf;
    this.src = src;
    this.out = out;
    this.depth = 0;
    this.maxDepth = 0;
    this.equality = new Set(EQUALITY_KINDS.map((k) => ts.SyntaxKind[k]));
    this.lineStarts = [0];
    for (let k = src.indexOf("\n"); k !== -1; k = src.indexOf("\n", k + 1)) this.lineStarts.push(k + 1);
  }

  /** The 1-based line of an offset: line breaks are `\n` only, as in the tokenizer. */
  lineAt(pos) {
    const ls = this.lineStarts;
    let lo = 0;
    let hi = ls.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ls[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }

  start(n) { return n.getStart(this.sf); }
  lineOf(n) { return this.lineAt(this.start(n)); }
  text(n) { return this.src.slice(this.start(n), n.end); }

  record(kind, entry, a, b) { this.out[kind].push({ entry, a, b }); }
  recordNode(kind, entry, n) { this.record(kind, entry, this.start(n), n.end); }

  other(a, b) { return { [TS_LAZY]: true, a, b, line: this.lineAt(a), done: null, assign: null }; }
  otherOf(n) { return this.other(this.start(n), n.end); }

  /** The stored form of an Expr: a lazy `other` gets its idents now. */
  mat(x) {
    if (!x || !x[TS_LAZY]) return x;
    if (!x.done) x.done = { kind: "other", idents: identsOf(this.src.slice(x.a, x.b)), line: x.line };
    return x.done;
  }

  has(n, kind) { return (n.modifiers ?? []).some((m) => m.kind === kind); }

  decorators(n) {
    for (const m of n.modifiers ?? []) if (m.kind === this.K.Decorator) this.expr(m.expression);
  }

  /** The value of a string literal, cooked by the tokenizer as the recogniser cooks it. */
  cook(n) {
    const [tok] = tokenize(this.text(n));
    return tok && tok.type === "string" ? tok.value : n.text;
  }

  /** An object or pattern key, or null for a computed one (whose expression is read). */
  keyOf(name) {
    const K = this.K;
    switch (name.kind) {
      case K.Identifier: case K.PrivateIdentifier: return name.text;
      case K.StringLiteral: return this.cook(name);
      case K.NumericLiteral: case K.BigIntLiteral: return keyOf({ type: "number", value: this.text(name) });
      case K.ComputedPropertyName: this.expr(name.expression); return null;
      default: return null;
    }
  }

  // ---------------------------------------------------------------- statements

  statements(list, top) {
    for (const st of list) this.statement(st, top);
  }

  statement(n, top) {
    if (++this.depth > this.maxDepth) this.maxDepth = this.depth;
    try { this.statementInner(n, top); } finally { this.depth--; }
  }

  statementInner(n, top) {
    const K = this.K;
    switch (n.kind) {
      case K.Block:
        this.statements(n.statements, false);
        return;
      case K.VariableStatement:
        this.declarations(n.declarationList, top, this.has(n, K.ExportKeyword));
        return;
      case K.ExpressionStatement: {
        const x = this.expr(n.expression);
        if (x && top && x.assign) this.exportAssign(x.assign);
        return;
      }
      case K.IfStatement:
        this.expr(n.expression);
        this.statement(n.thenStatement, top);
        if (n.elseStatement) this.statement(n.elseStatement, top);
        return;
      case K.ForStatement:
        if (n.initializer) this.forInit(n.initializer);
        if (n.condition) this.expr(n.condition);
        if (n.incrementor) this.expr(n.incrementor);
        this.statement(n.statement, top);
        return;
      case K.ForInStatement:
      case K.ForOfStatement:
        this.forInit(n.initializer);
        this.expr(n.expression);
        this.statement(n.statement, top);
        return;
      case K.WhileStatement:
      case K.WithStatement:
        this.expr(n.expression);
        this.statement(n.statement, top);
        return;
      case K.DoStatement:
        this.statement(n.statement, top);
        this.expr(n.expression);
        return;
      case K.LabeledStatement:
        this.statement(n.statement, top);
        return;
      case K.ReturnStatement:
      case K.ThrowStatement:
        if (n.expression) this.expr(n.expression);
        return;
      case K.SwitchStatement:
        this.expr(n.expression);
        for (const c of n.caseBlock.clauses) {
          if (c.kind === K.CaseClause) this.expr(c.expression);
          this.statements(c.statements, false);
        }
        return;
      case K.TryStatement:
        this.statement(n.tryBlock, false);
        if (n.catchClause) {
          if (n.catchClause.variableDeclaration) this.pattern(n.catchClause.variableDeclaration.name);
          this.statement(n.catchClause.block, false);
        }
        if (n.finallyBlock) this.statement(n.finallyBlock, false);
        return;
      case K.FunctionDeclaration:
        this.fn(n);
        return;
      case K.ClassDeclaration:
        this.cls(n);
        return;
      case K.EnumDeclaration:
        this.enumDecl(n, top);
        return;
      case K.ModuleDeclaration:
        // `declare module`, `declare namespace` and `declare global` hold no code.
        if (this.has(n, K.DeclareKeyword)) return;
        if (n.body?.kind === K.ModuleBlock) this.statements(n.body.statements, false);
        else if (n.body) this.statement(n.body, false);
        return;
      case K.ImportDeclaration:
        this.importDecl(n);
        return;
      case K.ImportEqualsDeclaration:
        this.importEquals(n);
        return;
      case K.ExportDeclaration:
        this.exportDecl(n, top);
        return;
      case K.ExportAssignment: {
        const v = this.expr(n.expression);
        if (!n.isExportEquals && v && top) this.out.exports.set("default", this.mat(v));
        return;
      }
      default:
        // Types, interfaces, empty and jump statements: nothing to read.
        return;
    }
  }

  forInit(init) {
    if (init.kind === this.K.VariableDeclarationList) this.declarations(init, false, false);
    else this.expr(init);
  }

  /** `module.exports = x`, `exports.N = x` and `module.exports.N = x` at the top level. */
  exportAssign({ target, value }) {
    const ex = this.out.exports;
    if (target.length === 2 && target[0] === "module" && target[1] === "exports") ex.set("default", value);
    else if (target.length === 2 && target[0] === "exports") ex.set(target[1], value);
    else if (target.length === 3 && target[0] === "module" && target[1] === "exports") ex.set(target[2], value);
  }

  declarations(list, top, exported) {
    const F = this.ts.NodeFlags;
    const kind = list.flags & F.Const ? "const" : list.flags & F.Let ? "let" : "var";
    for (const d of list.declarations) {
      const pat = this.pattern(d.name);
      if (!d.initializer) continue;
      const init = this.mat(this.expr(d.initializer));
      if (pat && init) this.bind(pat, init, d, kind, top, exported);
    }
  }

  bind(pat, init, d, kind, top, exported) {
    const spec = requireOf(init);
    if (pat.kind === "ident") {
      this.recordNode("assigns", { target: [pat.name], value: init, line: pat.line }, d);
      if (top && kind === "const") this.out.topDecls.set(pat.name, init);
      if (exported && top) this.out.exports.set(pat.name, init);
      if (spec !== null) this.recordNode("bindings", { local: pat.name, imported: "*", specifier: spec, line: pat.line }, d.name);
    } else if (pat.kind === "object" && spec !== null) {
      for (const en of pat.entries) this.recordNode("bindings", { local: en.local, imported: en.key, specifier: spec, line: en.line }, en.node);
    }
  }

  /** A binding name: an identifier, or an object or array pattern (object ones are recorded). */
  pattern(n) {
    const K = this.K;
    if (n.kind === K.Identifier) return { kind: "ident", name: n.text, line: this.lineOf(n) };
    if (n.kind === K.ArrayBindingPattern) {
      for (const el of n.elements) {
        if (el.kind !== K.BindingElement) continue;
        this.pattern(el.name);
        if (el.initializer) this.expr(el.initializer);
      }
      return { kind: "array" };
    }
    if (n.kind !== K.ObjectBindingPattern) return null;
    const names = [];
    const entries = [];
    for (const el of n.elements) {
      if (el.dotDotDotToken) this.pattern(el.name);
      else {
        const key = this.keyOf(el.propertyName ?? el.name);
        const inner = this.pattern(el.name);
        if (key !== null && inner?.kind === "ident") entries.push({ key, local: inner.name, line: inner.line, node: el.name });
        if (key !== null) names.push(key);
      }
      if (el.initializer) this.expr(el.initializer);
    }
    this.recordNode("destructured", { names, line: this.lineOf(n) }, n);
    return { kind: "object", entries, line: this.lineOf(n) };
  }

  /** Decorators, parameters and body of any function-like node. */
  fn(n) {
    this.decorators(n);
    for (const p of n.parameters) {
      this.decorators(p);
      this.pattern(p.name);
      if (p.initializer) this.expr(p.initializer);
    }
    if (!n.body) return;
    if (n.body.kind === this.K.Block) this.statement(n.body, false);
    else this.expr(n.body);
  }

  cls(n) {
    const K = this.K;
    this.decorators(n);
    for (const h of n.heritageClauses ?? []) {
      if (h.token === K.ExtendsKeyword) for (const t of h.types) this.expr(t.expression);
    }
    for (const m of n.members) {
      if (m.name?.kind === K.ComputedPropertyName) this.expr(m.name.expression);
      switch (m.kind) {
        case K.PropertyDeclaration:
          this.decorators(m);
          if (m.initializer) this.expr(m.initializer);
          break;
        case K.MethodDeclaration: case K.Constructor: case K.GetAccessor: case K.SetAccessor:
          this.fn(m);
          break;
        case K.ClassStaticBlockDeclaration:
          this.statement(m.body, false);
          break;
        default:
          break;
      }
    }
  }

  enumDecl(n, top) {
    const K = this.K;
    const props = [];
    for (const m of n.members) {
      const key = m.name.kind === K.Identifier ? m.name.text : m.name.kind === K.StringLiteral ? this.cook(m.name) : null;
      if (m.name.kind === K.ComputedPropertyName) this.expr(m.name.expression);
      const value = m.initializer ? this.mat(this.expr(m.initializer)) : { kind: "other", idents: [], line: this.lineOf(m.name) };
      if (key !== null && value) props.push({ key, value });
    }
    if (!top) return;
    // The members list starts right after the `{`, whose line the entry carries.
    const obj = { kind: "object", props, line: this.lineAt(n.members.pos - 1) };
    this.out.topDecls.set(n.name.text, obj);
    this.out.exports.set(n.name.text, obj);
  }

  importDecl(n) {
    const K = this.K;
    const c = n.importClause;
    if (!c || c.isTypeOnly || n.moduleSpecifier.kind !== K.StringLiteral) return;
    const specifier = this.cook(n.moduleSpecifier);
    const found = [];
    if (c.name) found.push({ local: c.name.text, imported: "default", node: c.name });
    const nb = c.namedBindings;
    if (nb?.kind === K.NamespaceImport) found.push({ local: nb.name.text, imported: "*", node: nb.name });
    else if (nb?.kind === K.NamedImports) {
      for (const el of nb.elements) {
        if (el.isTypeOnly) continue;
        found.push({ local: el.name.text, imported: el.propertyName ? this.keyOf(el.propertyName) : el.name.text, node: el.name });
      }
    }
    for (const f of found) this.recordNode("bindings", { local: f.local, imported: f.imported, specifier, line: this.lineOf(f.node) }, f.node);
  }

  /** `import x = require("m")` (a call to require) and `import x = A.B` (member reads). */
  importEquals(n) {
    const K = this.K;
    const ref = n.moduleReference;
    if (ref.kind === K.ExternalModuleReference) {
      const args = ref.expression ? [this.mat(this.expr(ref.expression))] : [];
      const line = this.lineOf(ref);
      this.recordNode("calls", { callee: ["require"], args, line }, ref);
      const spec = args.length === 1 && args[0].kind === "string" ? args[0].value : null;
      if (spec !== null && !n.isTypeOnly) this.recordNode("bindings", { local: n.name.text, imported: "*", specifier: spec, line: this.lineOf(n.name) }, n.name);
      return;
    }
    const names = [];
    let q = ref;
    while (q.kind === K.QualifiedName) { names.push(q); q = q.left; }
    const a = this.start(q);
    const line = this.lineAt(a);
    const path = [q.text];
    for (let k = names.length - 1; k >= 0 && path.length < MAX_CHAIN_TS; k--) {
      this.record("members", { object: path.slice(), prop: names[k].right.text, line }, a, names[k].end);
      path.push(names[k].right.text);
    }
  }

  exportDecl(n, top) {
    const K = this.K;
    if (n.moduleSpecifier || n.isTypeOnly || !top || n.exportClause?.kind !== K.NamedExports) return;
    for (const el of n.exportClause.elements) {
      if (el.isTypeOnly) continue;
      const localNode = el.propertyName ?? el.name;
      const exported = this.keyOf(el.name);
      this.out.exports.set(exported, null);
      this.out.exportRefs.push({ local: this.keyOf(localNode), exported, line: this.lineOf(localNode) });
    }
  }

  // ---------------------------------------------------------------- expressions

  /** The Expr of an expression node (a lazy `other` until stored), recording its shapes. */
  expr(n) {
    if (++this.depth > this.maxDepth) this.maxDepth = this.depth;
    try { return this.exprInner(n); } finally { this.depth--; }
  }

  exprInner(n) {
    const K = this.K;
    switch (n.kind) {
      case K.StringLiteral:
        return { kind: "string", value: this.cook(n), line: this.lineOf(n) };
      case K.RegularExpressionLiteral: {
        const t = this.text(n);
        return { kind: "regex", source: t.slice(1, t.lastIndexOf("/")), line: this.lineOf(n) };
      }
      case K.NoSubstitutionTemplateLiteral:
      case K.TemplateExpression:
        return this.template(n);
      case K.NumericLiteral: case K.BigIntLiteral: case K.TrueKeyword: case K.FalseKeyword: case K.NullKeyword:
        return this.otherOf(n);
      case K.ObjectLiteralExpression:
        return this.objectLit(n);
      case K.ArrayLiteralExpression:
        return this.arrayLit(n);
      case K.ArrowFunction:
      case K.FunctionExpression:
        this.fn(n);
        return this.otherOf(n);
      case K.ClassExpression:
        this.cls(n);
        return this.otherOf(n);
      case K.AsExpression:
      case K.SatisfiesExpression:
      case K.TypeAssertionExpression: {
        const x = this.expr(n.expression);
        // A binary expression's `other` takes in the `as T` after it, as the recogniser's does.
        let inner = n.expression;
        while (inner.kind === K.AsExpression || inner.kind === K.SatisfiesExpression) inner = inner.expression;
        if (n.kind !== K.TypeAssertionExpression && inner.kind === K.BinaryExpression && !this.assignOrComma(inner)) return this.otherOf(n);
        return x;
      }
      case K.BinaryExpression:
        return this.binary(n);
      case K.ConditionalExpression:
        this.expr(n.condition);
        this.expr(n.whenTrue);
        this.expr(n.whenFalse);
        return this.otherOf(n);
      case K.PrefixUnaryExpression: case K.PostfixUnaryExpression:
        this.expr(n.operand);
        return this.otherOf(n);
      case K.TypeOfExpression: case K.VoidExpression: case K.DeleteExpression: case K.AwaitExpression:
      case K.SpreadElement:
        this.expr(n.expression);
        return this.otherOf(n);
      case K.YieldExpression:
        if (n.expression) this.expr(n.expression);
        return this.otherOf(n);
      case K.JsxElement: case K.JsxSelfClosingElement: case K.JsxFragment:
        this.jsx(n);
        return this.otherOf(n);
      case K.Identifier: case K.ThisKeyword: case K.SuperKeyword: case K.ParenthesizedExpression:
      case K.PropertyAccessExpression: case K.ElementAccessExpression: case K.CallExpression:
      case K.NewExpression: case K.NonNullExpression: case K.TaggedTemplateExpression: case K.MetaProperty:
        return this.postfix(n, false);
      default:
        this.children(n);
        return this.otherOf(n);
    }
  }

  /** The expressions under a node of any other kind; type nodes are skipped. */
  children(n) {
    const ts = this.ts;
    ts.forEachChild(n, (c) => {
      if (ts.isTypeNode(c)) return;
      if (ts.isExpression(c)) this.expr(c);
      else this.children(c);
    });
  }

  assignOrComma(n) {
    const K = this.K;
    const op = n.operatorToken.kind;
    return op === K.CommaToken || (op >= K.FirstAssignment && op <= K.LastAssignment);
  }

  binary(n) {
    const K = this.K;
    const op = n.operatorToken.kind;
    const left = this.expr(n.left);
    const right = this.expr(n.right);
    const x = this.otherOf(n);
    if (op === K.EqualsToken && left && left.kind === "ident" && right) {
      const value = this.mat(right);
      this.recordNode("assigns", { target: left.path, value, line: left.line }, n);
      x.assign = { target: left.path, value };
    } else if (this.equality.has(op) && left && right) {
      this.recordNode("compares", { left: this.mat(left), op: n.operatorToken.getText(this.sf), right: this.mat(right), line: this.lineOf(n) }, n);
    }
    return x;
  }

  template(n) {
    const text = this.text(n);
    const [tok] = tokenize(text);
    if (n.kind === this.K.TemplateExpression) for (const span of n.templateSpans) this.expr(span.expression);
    return { kind: "template", quasis: tok && tok.type === "template" ? tok.quasis.slice() : [], idents: identsOf(text), line: this.lineOf(n) };
  }

  objectLit(n) {
    const K = this.K;
    const props = [];
    let ok = true;
    for (const p of n.properties) {
      switch (p.kind) {
        case K.PropertyAssignment: {
          const key = this.keyOf(p.name);
          const v = this.expr(p.initializer);
          if (v && key !== null) props.push({ key, value: this.mat(v) });
          else ok = false;
          break;
        }
        case K.ShorthandPropertyAssignment:
          if (p.objectAssignmentInitializer) {
            ok = false;
            this.expr(p.objectAssignmentInitializer);
          } else props.push({ key: p.name.text, value: { kind: "ident", path: [p.name.text], line: this.lineOf(p.name) } });
          break;
        case K.SpreadAssignment:
          ok = false;
          this.expr(p.expression);
          break;
        default:
          // A method or an accessor.
          ok = false;
          if (p.name?.kind === K.ComputedPropertyName) this.expr(p.name.expression);
          if (p.parameters) this.fn(p);
          break;
      }
    }
    return ok ? { kind: "object", props, line: this.lineOf(n) } : this.otherOf(n);
  }

  arrayLit(n) {
    const K = this.K;
    const items = [];
    let ok = true;
    for (const el of n.elements) {
      if (el.kind === K.OmittedExpression) ok = false;
      else if (el.kind === K.SpreadElement) {
        ok = false;
        this.expr(el.expression);
      } else {
        const x = this.expr(el);
        if (x) items.push(this.mat(x));
        else ok = false;
      }
    }
    return ok ? { kind: "array", items, line: this.lineOf(n) } : this.otherOf(n);
  }

  args(list) {
    const out = [];
    for (const a of list ?? []) {
      const x = this.expr(a);
      if (x) out.push(this.mat(x));
    }
    return out;
  }

  /** JSX: attributes are never statements; code in braces is read. */
  jsx(n) {
    const K = this.K;
    const attrs = n.kind === K.JsxElement ? n.openingElement.attributes : n.kind === K.JsxSelfClosingElement ? n.attributes : null;
    for (const a of attrs?.properties ?? []) {
      if (a.kind === K.JsxSpreadAttribute) this.expr(a.expression);
      else if (a.initializer) this.jsxChild(a.initializer);
    }
    for (const c of n.children ?? []) this.jsxChild(c);
  }

  jsxChild(c) {
    const K = this.K;
    if (c.kind === K.JsxExpression) {
      if (c.expression) this.expr(c.expression);
    } else if (c.kind === K.JsxElement || c.kind === K.JsxSelfClosingElement || c.kind === K.JsxFragment) this.jsx(c);
  }

  /**
   * A member, call and non-null chain, read link by link as the recogniser's postfix loop reads
   * it, so the 64-link cap and the receivers come out the same. `noCall` reads the target of `new`.
   */
  postfix(top, noCall) {
    const K = this.K;
    const links = [];
    let n = top;
    for (;;) {
      if (n.kind === K.PropertyAccessExpression || n.kind === K.ElementAccessExpression || n.kind === K.NonNullExpression) {
        links.push(n);
        n = n.expression;
      } else if (n.kind === K.TaggedTemplateExpression && !noCall) {
        links.push(n);
        n = n.tag;
      } else if (n.kind === K.CallExpression && n.expression.kind !== K.ImportKeyword && !noCall) {
        links.push(n);
        n = n.expression;
      } else break;
    }
    const s = this.start(n);
    const line = this.lineAt(s);
    const e = this.primary(n);
    let path = e && e.kind === "ident" ? e.path.slice() : null;
    let base = path ? null : e;
    let tail = [];
    let end = n.end;
    const collapse = () => {
      base = this.other(s, end);
      path = null;
      tail = [];
    };
    const member = (name) => {
      if ((path ? path.length : tail.length) >= MAX_CHAIN_TS) collapse();
      if (path) {
        this.record("members", { object: path.slice(), prop: name, line }, s, end);
        path.push(name);
      } else tail.push(name);
    };
    for (let k = links.length - 1; k >= 0; k--) {
      const l = links[k];
      end = l.end;
      if (l.kind === K.PropertyAccessExpression) member(l.name.text);
      else if (l.kind === K.ElementAccessExpression) {
        if (l.argumentExpression.kind === K.StringLiteral) member(this.cook(l.argumentExpression));
        else {
          this.expr(l.argumentExpression);
          collapse();
        }
      } else if (l.kind === K.TaggedTemplateExpression) {
        this.template(l.template);
        collapse();
      } else if (l.kind === K.CallExpression) {
        const args = this.args(l.arguments);
        const callee = path ?? (tail.length ? tail : null);
        if (callee) {
          const call = { kind: "call", callee: callee.slice(), args, line };
          const entry = { callee: call.callee, args, line };
          if (!path) {
            call.receiver = this.mat(base);
            entry.receiver = call.receiver;
          }
          this.record("calls", entry, s, end);
          base = call;
          path = null;
          tail = [];
        } else collapse();
      }
    }
    if (path) return { kind: "ident", path, line };
    if (tail.length) return this.other(s, end);
    return base ?? this.other(s, end);
  }

  /** The start of a chain: a name, `this`, `super`, a parenthesised expression, `new`, `import(…)` or another expression. */
  primary(n) {
    const K = this.K;
    switch (n.kind) {
      case K.Identifier: return { kind: "ident", path: [n.text], line: this.lineOf(n) };
      case K.ThisKeyword: return { kind: "ident", path: ["this"], line: this.lineOf(n) };
      case K.SuperKeyword: return { kind: "ident", path: ["super"], line: this.lineOf(n) };
      case K.ParenthesizedExpression: return this.expr(n.expression) ?? this.otherOf(n);
      case K.NewExpression: return this.newExpr(n);
      case K.CallExpression: // import(…)
        this.args(n.arguments);
        return this.otherOf(n);
      case K.MetaProperty: return this.otherOf(n);
      default: return this.expr(n);
    }
  }

  newExpr(n) {
    const target = this.postfix(n.expression, true);
    const args = this.args(n.arguments);
    if (!target || target.kind !== "ident") return this.otherOf(n);
    const call = { kind: "call", callee: target.path.slice(), args, line: this.lineOf(n) };
    this.recordNode("calls", { callee: call.callee, args, line: call.line }, n);
    return call;
  }
}
