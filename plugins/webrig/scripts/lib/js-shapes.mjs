// Source shapes of one JS/TS file: calls, assignments, member reads, destructuring, comparisons,
// exports and import bindings. No dependencies; Node 22+.
//
// Without TypeScript, a token-level recogniser reads the file (lib/js-recogniser.mjs, over the
// tokens of lib/js-tokens.mjs). It is not a full parser: a construct it cannot fit into a shape is
// skipped, never reported as another shape.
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

import { tokenize, scanTokens } from "./js-tokens.mjs";
import { Recogniser } from "./js-recogniser.mjs";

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
    exports: new Map(), exportRefs: [], topDecls: new Map(),
  };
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
