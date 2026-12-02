import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { tokenize } from "../../plugins/webrig/scripts/lib/js-tokens.mjs";
import { decoratorsOf, identsOf, shapesOf as shapesOfAnyPath, shapesOfTypeScript } from "../../plugins/webrig/scripts/lib/js-shapes.mjs";
import { loadTypeScript } from "../../plugins/webrig/scripts/lib/imports.mjs";

// Every source a test shapes is kept, and the parity test at the end runs each through both paths.
const sources = new Set();
const recognise = (src) => shapesOfAnyPath(src, null);
const shapesOf = (src) => {
  sources.add(src);
  return recognise(src);
};

const str = (value, line = 1) => ({ kind: "string", value, line });
const id = (path, line = 1) => ({ kind: "ident", path, line });
const brief = (tokens) => tokens.map((t) => [t.type, t.value]);

// ---------------------------------------------------------------- tokens

test("tokenize: comments dropped, strings unescaped, BOM stripped, CRLF lines", () => {
  const toks = tokenize('\uFEFF// c\r\n/* a\r\nb */ x = "a\\tb\\u0041\\x42";\r\ny');
  assert.deepEqual(brief(toks), [["ident", "x"], ["punct", "="], ["string", "a\tbAB"], ["punct", ";"], ["ident", "y"]]);
  assert.deepEqual(toks.map((t) => t.line), [3, 3, 3, 3, 4]);
});

test("tokenize: regex versus divide by the previous significant token", () => {
  assert.deepEqual(brief(tokenize("a / b / c")).map((t) => t[0]), ["ident", "punct", "ident", "punct", "ident"]);
  assert.deepEqual(brief(tokenize("x = /[/]a\\//g; return /b/")), [
    ["ident", "x"], ["punct", "="], ["regex", "[/]a\\/"], ["punct", ";"], ["ident", "return"], ["regex", "b"],
  ]);
  assert.equal(tokenize("/a/gi")[0].flags, "gi");
  assert.deepEqual(brief(tokenize("(a)/2")).map((t) => t[1]), ["(", "a", ")", "/", "2"]);
  assert.deepEqual(brief(tokenize("if (x) /r/.test(y)"))[4], ["regex", "r"]);
});

test("tokenize: template quasis cooked, expressions as nested token lists", () => {
  const [t] = tokenize("`a\\n${b + `c${d}`}e${ {f:1}.f }`");
  assert.equal(t.type, "template");
  assert.deepEqual(t.quasis, ["a\n", "e", ""]);
  assert.equal(t.exprs.length, 2);
  assert.deepEqual(brief(t.exprs[0]).slice(0, 2), [["ident", "b"], ["punct", "+"]]);
  assert.deepEqual(t.exprs[0][2].quasis, ["c", ""]);
  assert.deepEqual(brief(t.exprs[0][2].exprs[0]), [["ident", "d"]]);
  assert.deepEqual(brief(t.exprs[1]).map((x) => x[1]), ["{", "f", ":", "1", "}", ".", "f"]);
});

// ---------------------------------------------------------------- brief cases

test("router.get with a string and an identifier", () => {
  const s = shapesOf('router.get("/users/:id", h)');
  assert.deepEqual(s.calls[0], { callee: ["router", "get"], args: [str("/users/:id"), id(["h"])], line: 1 });
});

test("template literal arguments", () => {
  assert.deepEqual(shapesOf("app.use(`/v1`, r)").calls[0].args[0], { kind: "template", quasis: ["/v1"], idents: [], line: 1 });
  assert.deepEqual(shapesOf("cache.get(`t:${tenantId}:${companyId}`)").calls[0].args[0],
    { kind: "template", quasis: ["t:", ":", ""], idents: ["tenantId", "companyId"], line: 1 });
});

test("storage call and storage property assignment", () => {
  assert.deepEqual(shapesOf('localStorage.setItem("k", accessToken)').calls[0].callee, ["localStorage", "setItem"]);
  assert.deepEqual(shapesOf("localStorage.token = x").assigns, [{ target: ["localStorage", "token"], value: id(["x"]), line: 1 }]);
});

test("comparison on .message", () => {
  assert.deepEqual(shapesOf('if (e.message === "No access") {}').compares,
    [{ left: id(["e", "message"]), op: "===", right: str("No access"), line: 1 }]);
  for (const op of ["==", "!==", "!="]) assert.equal(shapesOf(`a.message ${op} "x"`).compares[0].op, op);
});

test("destructuring and member access", () => {
  assert.deepEqual(shapesOf("const { email, upn } = claims").destructured, [{ names: ["email", "upn"], line: 1 }]);
  assert.deepEqual(shapesOf("user.preferred_username").members, [{ object: ["user"], prop: "preferred_username", line: 1 }]);
});

test("exported route table", () => {
  const e = shapesOf('export const ROUTES = [{ method: "GET", path: "/a" }]').exports;
  assert.deepEqual(e.get("ROUTES"), {
    kind: "array", line: 1,
    items: [{ kind: "object", line: 1, props: [{ key: "method", value: str("GET") }, { key: "path", value: str("/a") }] }],
  });
});

test("exported string enum", () => {
  assert.deepEqual(shapesOf('export enum Codes { NotFound = "NOT_FOUND" }').exports.get("Codes"),
    { kind: "object", props: [{ key: "NotFound", value: str("NOT_FOUND") }], line: 1 });
});

test("namespace import binding", () => {
  assert.deepEqual(shapesOf('import * as store from "../shared/store"').bindings,
    [{ local: "store", imported: "*", specifier: "../shared/store", line: 1 }]);
});

// ---------------------------------------------------------------- Review Focus 1

test("RF1: a commented-out call is not a call", () => {
  assert.deepEqual(shapesOf('// app.get("/x")').calls, []);
});

test("RF1: a comparison inside a string is not a comparison", () => {
  const s = shapesOf('"a.message === b"');
  assert.deepEqual([s.compares, s.members, s.calls], [[], [], []]);
});

test("RF1: a regex receiver with escaped slashes", () => {
  assert.deepEqual(brief(tokenize("/\\/\\//.test(s)")), [["regex", "\\/\\/"], ["punct", "."], ["ident", "test"], ["punct", "("], ["ident", "s"], ["punct", ")"]]);
  assert.deepEqual(shapesOf("/\\/\\//.test(s)").calls,
    [{ callee: ["test"], receiver: { kind: "regex", source: "\\/\\/", line: 1 }, args: [id(["s"])], line: 1 }]);
});

test("RF1: a template with a substitution stays a template", () => {
  assert.deepEqual(shapesOf("app.get(`/u/${id}`)").calls[0].args,
    [{ kind: "template", quasis: ["/u/", ""], idents: ["id"], line: 1 }]);
});

// ---------------------------------------------------------------- Review Focus 2

test("RF2: CRLF and a BOM give identical shapes and lines", () => {
  const lf = [
    'import { a as b } from "m";',
    "/* one",
    "   two */ const k = `x:${t}`;",
    'router.get("/p", h); // tail',
    "if (e.message !== 'n') store.set(k, 1);",
  ].join("\n");
  const plain = shapesOf(lf);
  assert.deepEqual(shapesOf("\uFEFF" + lf.replace(/\n/g, "\r\n")), plain);
  assert.deepEqual(plain.calls.map((c) => [c.callee.join("."), c.line]), [["router.get", 4], ["store.set", 5]]);
  assert.equal(plain.compares[0].line, 5);
  assert.equal(plain.bindings[0].line, 1);
  assert.equal(plain.assigns[0].line, 3);
});

// ---------------------------------------------------------------- Review Focus 5

/** The same single-line minified source, about `bytes` long. */
function minified(bytes) {
  const chunk = 'function q(a,b){var c=a.get("/x/"+b,function(d){return d.message==="n"?e.f(`t:${a}:${b}`):/\\/x/.test(d)});' +
    "return{g:[1,2,c],h:a/b/2,i:{j:'k'}}}!function(){l.m=n(o,[p,q])}();";
  return chunk.repeat(Math.ceil(bytes / chunk.length));
}

/** The time `shapesOf` takes on `src` (the faster of two runs, in ms), and its result. */
function timeShapes(src) {
  let ms = Infinity;
  let s;
  for (let k = 0; k < 2; k++) {
    const t0 = performance.now();
    s = recognise(src);
    ms = Math.min(ms, performance.now() - t0);
  }
  return { ms, s };
}

test("RF5: shaping time grows linearly from 256 KB to 2 MB of minified source", () => {
  const small = timeShapes(minified(256 * 1024));
  const large = timeShapes(minified(2 * 1024 * 1024));
  assert.ok(large.s.calls.length > 1e4);
  assert.ok(large.ms <= 10 * small.ms, `256 KB took ${Math.round(small.ms)} ms, 2 MB took ${Math.round(large.ms)} ms`);
  assert.ok(large.ms < 10 * 1000, `2 MB took ${Math.round(large.ms)} ms`);
});

// ---------------------------------------------------------------- the rest of the contract

test("exports: default, module.exports, exports.N and an export list", () => {
  const s = shapesOf([
    'const a = "x";',
    "export { a as b, c, a as default };",
    "exports.N = r;",
    "module.exports.M = 1;",
    'enum Local { A = "a", B }',
  ].join("\n"));
  assert.deepEqual([...s.exports.keys()], ["b", "c", "default", "N", "M", "Local"]);
  assert.deepEqual(s.exports.get("b"), str("x"));
  assert.deepEqual(s.exports.get("c"), id(["c"], 2));
  assert.deepEqual(s.exports.get("N"), id(["r"], 3));
  assert.deepEqual(s.exports.get("M"), { kind: "other", idents: [], line: 4 });
  assert.deepEqual(s.exports.get("Local").props[1], { key: "B", value: { kind: "other", idents: [], line: 5 } });
  assert.deepEqual(shapesOf("export default router").exports.get("default"), id(["router"]));
  assert.deepEqual(shapesOf("module.exports = { a }").exports.get("default"),
    { kind: "object", props: [{ key: "a", value: id(["a"]) }], line: 1 });
  assert.equal(shapesOf('export { a } from "m"; export * from "n"').exports.size, 0);
});

test("bindings: default, named, require and type-only imports", () => {
  const s = shapesOf([
    'import d, { a as b, c } from "m";',
    'import type { T } from "t";',
    'const ns = require("r");',
    'const { x, y: z } = require("q");',
  ].join("\n"));
  assert.deepEqual(s.bindings.map((b) => [b.local, b.imported, b.specifier, b.line]), [
    ["d", "default", "m", 1], ["b", "a", "m", 1], ["c", "c", "m", 1], ["ns", "*", "r", 3], ["x", "x", "q", 4], ["z", "y", "q", 4],
  ]);
});

test("calls: nested and chained in pre-order, with a call receiver", () => {
  const s = shapesOf("res.status(500).json({ code, message: m.text(x) })");
  assert.deepEqual(s.calls.map((c) => c.callee), [["json"], ["res", "status"], ["m", "text"]]);
  assert.deepEqual(s.calls[0].receiver, { kind: "call", callee: ["res", "status"], args: [{ kind: "other", idents: [], line: 1 }], line: 1 });
  assert.deepEqual(s.calls[0].args[0].props.map((p) => p.key), ["code", "message"]);
});

test("calls: computed string access, new, optional chaining and generics", () => {
  assert.deepEqual(shapesOf('window["localStorage"].setItem(k, v)').calls[0].callee, ["window", "localStorage", "setItem"]);
  assert.deepEqual(shapesOf("const r = new express.Router()").assigns[0].value,
    { kind: "call", callee: ["express", "Router"], args: [], line: 1 });
  assert.deepEqual(shapesOf("a?.b?.(c)").calls[0].callee, ["a", "b"]);
  assert.deepEqual(shapesOf('const [v] = useState<string | null>("")').calls[0].callee, ["useState"]);
  assert.deepEqual(shapesOf("(e as Error).message === 'x'").compares[0].left, id(["e", "message"]));
});

test("unknown constructs are skipped, never reshaped", () => {
  assert.deepEqual(shapesOf("obj[key](1); (function () {})()").calls, []);
  assert.equal(shapesOf("f({ ...base, code })").calls[0].args[0].kind, "other");
  assert.equal(shapesOf("f({ [k]: 1 })").calls[0].args[0].kind, "other");
  assert.equal(shapesOf("f([a, ...b])").calls[0].args[0].kind, "other");
  assert.deepEqual(shapesOf("a[i] = 1; a += 2").assigns, []);
});

test("method definitions are not calls; their bodies are scanned", () => {
  const src = [
    "class A extends B {",
    "  private x: Map<string, number> = new Map();",
    "  async get(req: Request, { id }: P): Promise<void> {",
    '    return { list() { return db.find("t") } };',
    "  }",
    "}",
    "const o = { put(a) { return a.b() }, async *g() {} };",
  ].join("\n");
  const s = shapesOf(src);
  assert.deepEqual(s.calls.map((c) => [c.callee.join("."), c.line]), [["Map", 2], ["db.find", 4], ["a.b", 7]]);
  assert.deepEqual(s.destructured, [{ names: ["id"], line: 3 }]);
});

test("JSX braces are read as code, never as object methods", () => {
  const s = shapesOf([
    "const a = <div>{foo(bar)}</div>;",
    '<button onClick={() => localStorage.setItem("t", tok)}>{user.email}</button>;',
    "<Field name={n} />;",
  ].join("\n"));
  assert.deepEqual(s.calls.map((c) => [c.callee.join("."), c.line]), [["foo", 1], ["localStorage.setItem", 2]]);
  assert.deepEqual(s.members.map((m) => [m.object.join("."), m.prop]), [["localStorage", "setItem"], ["user", "email"]]);
  assert.deepEqual(s.assigns.map((a) => a.target), [["a"]]);
});

test("TypeScript types and declarations do not produce shapes", () => {
  const src = [
    "type T = { a: string } | ((x: number) => void);",
    "interface I { m(): void }",
    "declare module 'x' { export function f(): void }",
    "function f<T>(a: T, b?: string): { k: T } { return g(a) }",
    "const h = async (x: number): Promise<number> => x * 2;",
  ].join("\n");
  const s = shapesOf(src);
  assert.deepEqual(s.calls.map((c) => c.callee), [["g"]]);
  assert.deepEqual(s.assigns.map((a) => a.target), [["h"]]);
  assert.deepEqual(s.assigns[0].value, { kind: "other", idents: ["async", "x", "Promise"], line: 5 });
});

// ---------------------------------------------------------------- review round 1

test("I1: JSX attributes are never assignments", () => {
  const a = shapesOf("<Input value={v} onChange={e => setV(e.target.value)} />");
  assert.deepEqual(a.assigns, []);
  assert.deepEqual(a.calls.map((c) => c.callee), [["setV"]]);
  assert.deepEqual(shapesOf("<RouterProvider router={router} />").assigns, []);
});

test("I1: a JSX closing tag does not swallow the code after it", () => {
  const s = shapesOf('<span>{a}</span><b onClick={() => localStorage.setItem("t", x)}>');
  assert.deepEqual(s.calls.map((c) => c.callee), [["localStorage", "setItem"]]);
  assert.deepEqual(shapesOf("<p>{done}/{total} {fmt(x)}</p>").calls.map((c) => c.callee), [["fmt"]]);
});

test("I1: JSX text with an apostrophe does not open a string", () => {
  const s = shapesOf(["<p>Don't do that</p>", '<button type="submit" onClick={() => go()}>'].join("\n"));
  assert.deepEqual(s.assigns, []);
  assert.deepEqual(s.calls.map((c) => [c.callee.join("."), c.line]), [["go", 2]]);
});

test("M1: idents are token-based, through identsOf", () => {
  const src = "x.delete + of + async(y) as T satisfies U; this.z, #p, object, `${w}`";
  assert.deepEqual(identsOf(src), ["x", "of", "async", "y", "as", "T", "satisfies", "U", "z", "w"]);
  const arg = "a.default + (async (b) => b.c)";
  assert.deepEqual(shapesOf(`f(${arg})`).calls[0].args[0].idents, identsOf(arg));
});

test("M2: numeric object keys are normalised", () => {
  assert.deepEqual(shapesOf("f({ 0x10: a, 1e3: b, 1_0: c, 7: d })").calls[0].args[0].props.map((p) => p.key), ["16", "1000", "10", "7"]);
});

test("M3: deep nesting stops early and says so", () => {
  for (const src of ["!".repeat(1e5) + "x", "a" + "**a".repeat(1e5), "f(".repeat(2e4) + ")".repeat(2e4)]) {
    assert.equal(shapesOf(src).partial, true, src.slice(0, 12));
  }
  let tpl = "x";
  for (let k = 0; k < 3000; k++) tpl = "`${" + tpl + "}`";
  assert.equal(shapesOf(tpl).partial, true);
  assert.equal(shapesOf('router.get("/a", h)').partial, undefined);
});

test("M4: a long member chain is capped", () => {
  const s = shapesOf("a" + ".b".repeat(5000) + "()");
  assert.ok(s.members.length <= 64, String(s.members.length));
});

test("M7: comments between call tokens", () => {
  assert.deepEqual(shapesOf('router /* a */ . /* b */ get // c\n ("/a", h)').calls.map((c) => [c.callee, c.line]), [[["router", "get"], 1]]);
});

test("M7: an astral escape in a string", () => {
  assert.deepEqual(shapesOf('f("\\u{1F600}")').calls[0].args[0], str("\u{1F600}"));
});

test("M7: an arrow with an object body", () => {
  const s = shapesOf("const f = () => ({ a: g() })");
  assert.deepEqual(s.calls.map((c) => c.callee), [["g"]]);
  assert.equal(s.assigns[0].value.kind, "other");
});

test("M7: export default function has no exports entry", () => {
  const s = shapesOf("export default function h() { k() }");
  assert.equal(s.exports.size, 0);
  assert.deepEqual(s.calls.map((c) => c.callee), [["k"]]);
});

test("C2: a regex that starts with > is still a regex outside a JSX tag", () => {
  assert.deepEqual(shapesOf('s.replace(/>/g, "&gt;")').calls[0].args, [{ kind: "regex", source: ">", line: 1 }, str("&gt;")]);
  assert.deepEqual(brief(tokenize("<A b={x} /> t / u")).slice(6), [["punct", "}"], ["punct", "/"], ["punct", ">"], ["ident", "t"], ["punct", "/"], ["ident", "u"]]);
});

test("M7: a regex after } and after else", () => {
  const s = shapesOf("if (a) {}\n/x/.test(s); if (b) c(); else /y/.test(t)");
  assert.deepEqual(s.calls.filter((c) => c.receiver).map((c) => c.receiver.source), ["x", "y"]);
});

// ---------------------------------------------------------------- read as TypeScript reads it (Task 3)

test("T3: a JSX element is one `other`, and its text is never code", () => {
  assert.deepEqual(shapesOf("const a = <div>{foo(bar)}</div>;").assigns[0].value, { kind: "other", idents: ["div", "foo", "bar"], line: 1 });
  assert.deepEqual(shapesOf("<L><p>call(me) or user.name</p>{f()}</L>;").calls.map((c) => c.callee), [["f"]]);
  assert.deepEqual(shapesOf("<L><a href={u}>https://x.test/p</a>\n{g()}</L>;").calls.map((c) => c.callee), [["g"]]);
  assert.deepEqual(shapesOf("x = <Foo.Bar data-id={id}>{c}</Foo.Bar>;").assigns[0].value.idents, ["Foo", "Bar", "data", "id", "c"]);
});

test("T3: JSX braces and conditions are read as expressions", () => {
  assert.deepEqual(shapesOf("<A style={{ a: 1 } as React.CSSProperties} />;").members, []);
  assert.deepEqual(shapesOf("if ({}.hasOwnProperty.call(s, k)) i++;").calls[0].receiver, { kind: "object", props: [], line: 1 });
});

test("T3: for-of and for-in heads", () => {
  assert.deepEqual(shapesOf("for (const s of [].concat(short)) {}").calls[0].receiver, { kind: "array", items: [], line: 1 });
  assert.deepEqual(shapesOf("for (o in a = e.d, a) {}").assigns.map((a) => a.target), [["a"]]);
});

test("T3: a comparison is not a JSX tag, and a parenthesised list before `:` is not always an arrow", () => {
  assert.deepEqual(shapesOf("x = e < o.u.N ? e = o.u.N : 0").assigns.map((a) => a.target), [["x"], ["e"]]);
  assert.deepEqual(shapesOf("x = c ? (u = 1, Q.add(1)) : e => g(e)").calls.map((c) => c.callee), [["Q", "add"], ["g"]]);
  assert.deepEqual(shapesOf("const h = (d: Record<string, unknown>): P | null => f(d)").assigns[0].value,
    { kind: "other", idents: ["d", "Record", "P", "f"], line: 1 });
});

test("T3: yield* keeps its operand", () => {
  assert.deepEqual(shapesOf("function* g() { const r = yield* gen(); }").assigns[0].value, { kind: "other", idents: ["gen"], line: 1 });
});

// Switch cases as compares: each source with the compares both paths must give.
const SWITCHES = [
  ['switch (code) {\n  case "NOT_FOUND":\n    break;\n  default:\n    f();\n}\n',
    [{ left: id(["code"]), op: "===", right: str("NOT_FOUND", 2), line: 2 }]],
  ["switch (e.code) { case Codes.Blocked: case A: return 1; }",
    [{ left: id(["e", "code"]), op: "===", right: id(["Codes", "Blocked"]), line: 1 }, { left: id(["e", "code"]), op: "===", right: id(["A"]), line: 1 }]],
  ['switch (a) {\n  case "x":\n    switch (b) {\n      case "y": g();\n      default:\n    }\n  case c === d:\n}\n',
    [{ left: id(["a"]), op: "===", right: str("x", 2), line: 2 },
      { left: id(["b"], 3), op: "===", right: str("y", 4), line: 4 },
      { left: id(["a"]), op: "===", right: { kind: "other", idents: ["c", "d"], line: 7 }, line: 7 },
      { left: id(["c"], 7), op: "===", right: id(["d"], 7), line: 7 }]],
  ["switch (k) { default: h(); }", []],
];

test("switch: each case is a compares entry of the discriminant with the case expression; default records nothing", () => {
  for (const [src, compares] of SWITCHES) assert.deepEqual(shapesOf(src).compares, compares, src);
});

// ---------------------------------------------------------------- the TypeScript path


test("T3: decorators are read from both node layouts, each once", () => {
  const DECORATOR = 170;
  const dec = (name) => ({ kind: DECORATOR, expression: name });
  const [a, b, c] = [dec("a"), dec("b"), dec("c")];
  const keyword = { kind: 1 };
  // TypeScript before 4.8: decorators apart from modifiers.
  assert.deepEqual(decoratorsOf({ decorators: [a, b], modifiers: [keyword] }, DECORATOR), [a, b]);
  // TypeScript 4.8 and later: decorators among the modifiers.
  assert.deepEqual(decoratorsOf({ modifiers: [a, keyword, b] }, DECORATOR), [a, b]);
  // A node that has both, sharing nodes, counts each decorator once.
  assert.deepEqual(decoratorsOf({ decorators: [a, b], modifiers: [a, b, keyword, c] }, DECORATOR), [a, b, c]);
  assert.deepEqual(decoratorsOf({}, DECORATOR), []);
});

/**
 * TypeScript from WEBRIG_TEST_TYPESCRIPT_DIR: a directory holding node_modules/typescript, or the
 * typescript package directory itself (as invariants.test.mjs takes it). Null when the variable is unset.
 */
function typescriptFromEnv() {
  const dir = process.env.WEBRIG_TEST_TYPESCRIPT_DIR;
  if (!dir) return null;
  return loadTypeScript(dir) ?? loadTypeScript(resolve(dir, "..", "..")) ?? "unloadable";
}

const TS = typescriptFromEnv();
const NO_TS = "set WEBRIG_TEST_TYPESCRIPT_DIR to a directory holding node_modules/typescript to run it";

test("T3: with decorators in the pre-4.8 layout, the TypeScript path still reads them", { skip: TS ? false : NO_TS }, () => {
  assert.notEqual(TS, "unloadable", "WEBRIG_TEST_TYPESCRIPT_DIR does not hold a loadable typescript package");
  const K = TS.SyntaxKind;
  // TypeScript whose trees put decorators in `decorators`, as TypeScript before 4.8 does.
  const createSourceFile = (...a) => {
    const sf = TS.createSourceFile(...a);
    const move = (n) => {
      const decs = (n.modifiers ?? []).filter((m) => m.kind === K.Decorator);
      if (decs.length) {
        Object.defineProperty(n, "decorators", { value: decs, configurable: true });
        n.modifiers = n.modifiers.filter((m) => m.kind !== K.Decorator);
      }
      TS.forEachChild(n, move);
      for (const d of decs) TS.forEachChild(d, move);
    };
    move(sf);
    return sf;
  };
  const oldTs = new Proxy(TS, { get: (t, k) => (k === "createSourceFile" ? createSourceFile : t[k]) });
  const src = ["class C {", "  @Get(\"/x\")", "  list(@Query(\"q\") q) { return q; }", "}", ""].join(String.fromCharCode(10));
  const typed = shapesOfTypeScript(src, oldTs);
  assert.notEqual(typed, null);
  assert.deepEqual(typed.calls.map((c) => c.callee.join(".")), ["Get", "Query"]);
  assert.deepEqual(typed, recognise(src));
});

test("switch: the TypeScript path gives the same case compares", { skip: TS ? false : NO_TS }, () => {
  for (const [src, compares] of SWITCHES) assert.deepEqual(shapesOfTypeScript(src, TS).compares, compares, src);
});

test("parity: the TypeScript path gives the recogniser's shapes for every source above", { skip: TS ? false : NO_TS }, () => {
  assert.notEqual(TS, "unloadable", "WEBRIG_TEST_TYPESCRIPT_DIR does not hold a loadable typescript package");
  const all = [...sources, minified(256 * 1024)];
  assert.ok(all.length >= 50, String(all.length));
  const fellBack = [];
  for (const src of all) {
    const typed = shapesOfTypeScript(src, TS);
    if (typed === null) fellBack.push(src);
    else assert.deepEqual(typed, recognise(src), src.slice(0, 120));
    assert.deepEqual(shapesOfAnyPath(src, TS), recognise(src), src.slice(0, 120));
  }
  // Only sources TypeScript cannot read as TSX, or that are nested past the limits, fall back.
  const expected = all.filter((src) => /<b onClick|<button type=|^!!!|^a\*\*a|^f\(f\(|^`/.test(src));
  assert.deepEqual(fellBack.map((x) => x.slice(0, 40)), expected.map((x) => x.slice(0, 40)));
});
