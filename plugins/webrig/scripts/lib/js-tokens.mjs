// JS/TS tokens for the source-shape recogniser (lib/js-shapes.mjs). No dependencies; Node 22+.
// Not a full lexer: enough to keep comments, strings, template literals (with `${}` nesting) and
// regex literals from being mistaken for code. JSX is not recognised, but three rules keep JSX
// from turning into strings or regexes: no regex starts right after `<`, nor at a `/>` that follows
// `}` or `>` (a self-closing tag such as `<A b={x} />`), a regex whose flags are not valid flags
// (or that is followed by `>`, as in `</div>`) is punctuation, and a quote whose string does not
// close on its line is skipped (JSX text such as `Don't`).

// After one of these words, `/` starts a regex literal; after any other word it divides.
const REGEX_AFTER_WORD = new Set([
  "return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await",
]);
// After one of these, `/` divides; after any other punctuator (or at the start) it starts a regex.
// A `)` closing the condition of one of COND_WORDS is the exception: `if (x) /re/.test(y)`.
const DIVIDE_AFTER_PUNCT = new Set([")", "]", "++", "--", "<"]);
const COND_WORDS = new Set(["if", "while", "for", "with"]);
const REGEX_FLAGS = /^(?!.*(.).*\1)[dgimsuyv]*$/;
// Template substitutions nested deeper than this are skipped, and the result is marked partial.
const MAX_TEMPLATE_DEPTH = 100;

// Multi-character punctuators, longest first per leading character.
const PUNCT = new Map();
for (const p of [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "%=", "&=", "|=", "^=", "<<", ">>", "**",
]) { if (!PUNCT.has(p[0])) PUNCT.set(p[0], []); PUNCT.get(p[0]).push(p); }
for (const list of PUNCT.values()) list.sort((a, b) => b.length - a.length);

const ID_START = /[\p{ID_Start}$_]/u;
const ID_PART = /[\p{ID_Continue}$\u200c\u200d]/u;
const SPACE = /\s/;
const SIMPLE_ESCAPES = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v" };

const isDigit = (c) => c >= 48 && c <= 57;
const isAsciiIdStart = (c) => (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 36 || c === 95;
const isAsciiIdPart = (c) => isAsciiIdStart(c) || isDigit(c);

/**
 * Tokens of a JS/TS source, in source order:
 * `{ type: "ident"|"string"|"template"|"number"|"regex"|"punct", value, line }`.
 * - Comments are dropped, a leading BOM is stripped, and `\r\n` (or a lone `\r`) counts as one line break.
 * - A string's value is unescaped. A template carries `quasis` (cooked text) and `exprs` (the tokens
 *   of each `${}`, recursively); its value is the raw text between the backticks.
 * - A regex's value is its source, with `flags` beside it. Regex versus divide is decided by the
 *   previous significant token.
 * - Keywords are `ident` tokens. `withPos` adds `pos`, the token's offset in the normalised text.
 * @param {string} text
 * @param {boolean} [withPos]
 */
export function tokenize(text, withPos = false) {
  return scanTokens(text, withPos).tokens;
}

/** `tokenize`, plus `partial: true` when template nesting was too deep to read whole. */
export function scanTokens(text, withPos = false) {
  const src = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const n = src.length;
  let i = 0;
  let line = 1;
  let nextNl = src.indexOf("\n");
  let templateDepth = 0;
  let partial = false;

  /** The 1-based line of offset `pos`; offsets must be asked for in increasing order. */
  const lineAt = (pos) => {
    while (nextNl !== -1 && nextNl < pos) { line++; nextNl = src.indexOf("\n", nextNl + 1); }
    return line;
  };

  const make = (type, value, start) => {
    const tok = { type, value, line: lineAt(start) };
    if (withPos) tok.pos = start;
    return tok;
  };

  /** Cooked text of the escape at `j` (a backslash), and the offset after it. */
  const escape = (j) => {
    const e = src[j + 1];
    if (e === undefined) return ["", j + 1];
    if (e === "\n" || e === "\u2028" || e === "\u2029") return ["", j + 2];
    if (SIMPLE_ESCAPES[e] !== undefined) return [SIMPLE_ESCAPES[e], j + 2];
    if (e === "0" && !isDigit(src.charCodeAt(j + 2))) return ["\0", j + 2];
    if (e === "x") {
      const h = src.slice(j + 2, j + 4);
      if (/^[0-9a-fA-F]{2}$/.test(h)) return [String.fromCharCode(parseInt(h, 16)), j + 4];
    }
    if (e === "u") {
      if (src[j + 2] === "{") {
        const k = src.slice(j + 3, j + 10).indexOf("}");
        const h = k > 0 ? src.slice(j + 3, j + 3 + k) : "";
        if (/^[0-9a-fA-F]{1,6}$/.test(h) && parseInt(h, 16) <= 0x10ffff) return [String.fromCodePoint(parseInt(h, 16)), j + 4 + k];
      } else {
        const h = src.slice(j + 2, j + 6);
        if (/^[0-9a-fA-F]{4}$/.test(h)) return [String.fromCharCode(parseInt(h, 16)), j + 6];
      }
    }
    const cp = src.codePointAt(j + 1);
    const ch = String.fromCodePoint(cp);
    return [ch, j + 1 + ch.length];
  };

  const isIdPartAt = (j) => {
    const c = src.charCodeAt(j);
    if (c < 128) return isAsciiIdPart(c);
    return ID_PART.test(String.fromCodePoint(src.codePointAt(j)));
  };

  const readIdent = () => {
    const start = i;
    let name = "";
    let seg = i;
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 92 && src[i + 1] === "u") {
        name += src.slice(seg, i);
        const [s, k] = escape(i);
        name += s;
        i = k;
        seg = i;
      } else if (c < 128 ? isAsciiIdPart(c) : isIdPartAt(i)) {
        i += c >= 0xd800 && c <= 0xdbff ? 2 : 1;
      } else break;
    }
    return make("ident", name + src.slice(seg, i), start);
  };

  /** A string literal at `i`, or null when it does not close on its line (then it is not one). */
  const readString = (quote) => {
    const start = i;
    let out = "";
    let j = i + 1;
    let seg = j;
    while (j < n) {
      const c = src.charCodeAt(j);
      if (c === quote || c === 10) break;
      if (c === 92) {
        out += src.slice(seg, j);
        const [s, k] = escape(j);
        out += s;
        j = k;
        seg = j;
        continue;
      }
      j++;
    }
    if (src.charCodeAt(j) !== quote) return null;
    out += src.slice(seg, j);
    i = j + 1;
    return make("string", out, start);
  };

  const readNumber = () => {
    const start = i;
    const c1 = src[i + 1];
    if (src[i] === "0" && c1 && "xXbBoO".includes(c1)) {
      i += 2;
      while (i < n && /[0-9a-fA-F_]/.test(src[i])) i++;
    } else {
      while (i < n && (isDigit(src.charCodeAt(i)) || src[i] === "_")) i++;
      if (src[i] === ".") { i++; while (i < n && (isDigit(src.charCodeAt(i)) || src[i] === "_")) i++; }
      if (src[i] === "e" || src[i] === "E") {
        const s = src[i + 1] === "+" || src[i + 1] === "-" ? i + 2 : i + 1;
        if (isDigit(src.charCodeAt(s))) { i = s; while (i < n && isDigit(src.charCodeAt(i))) i++; }
      }
    }
    if (src[i] === "n") i++;
    return make("number", src.slice(start, i), start);
  };

  /**
   * A regex literal at `i`, or null when it is not one: the line ends before its closing slash,
   * its flags are not regex flags, or a `>` follows (a JSX closing tag such as `</div>`).
   */
  const readRegex = () => {
    let j = i + 1;
    let inClass = false;
    while (j < n) {
      const c = src[j];
      if (c === "\n") return null;
      if (c === "\\") {
        if (src[j + 1] === "\n" || j + 1 >= n) return null;
        j += 2;
        continue;
      }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
      j++;
    }
    if (j >= n) return null;
    let f = j + 1;
    while (f < n && isIdPartAt(f)) f++;
    const flags = src.slice(j + 1, f);
    if (!REGEX_FLAGS.test(flags) || src[f] === ">") return null;
    const tok = make("regex", src.slice(i + 1, j), i);
    tok.flags = flags;
    i = f;
    return tok;
  };

  /** The offset after the `}` closing the substitution that starts at `j`, by brace count alone. */
  const skipSubstitution = (j) => {
    let depth = 0;
    for (; j < n; j++) {
      if (src[j] === "{") depth++;
      else if (src[j] === "}" && depth-- === 0) return j + 1;
    }
    return n;
  };

  const readTemplate = () => {
    const start = i;
    const line0 = lineAt(start);
    const quasis = [];
    const exprs = [];
    let cooked = "";
    i++;
    let seg = i;
    let rawEnd = n;
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 96) { rawEnd = i; break; }
      if (c === 92) {
        cooked += src.slice(seg, i);
        const [s, k] = escape(i);
        cooked += s;
        i = k;
        seg = i;
        continue;
      }
      if (c === 36 && src.charCodeAt(i + 1) === 123) {
        quasis.push(cooked + src.slice(seg, i));
        cooked = "";
        i += 2;
        if (templateDepth >= MAX_TEMPLATE_DEPTH) {
          partial = true;
          i = skipSubstitution(i);
          exprs.push([]);
        } else {
          templateDepth++;
          exprs.push(lex(true));
          templateDepth--;
        }
        seg = i;
        continue;
      }
      i++;
    }
    quasis.push(cooked + src.slice(seg, Math.min(i, n)));
    if (i < n) i++;
    const tok = { type: "template", value: src.slice(start + 1, rawEnd), quasis, exprs, line: line0 };
    if (withPos) tok.pos = start;
    return tok;
  };

  const regexAllowed = (prev, condClose) => {
    if (!prev) return true;
    if (prev.type === "punct") return (prev.value === ")" && condClose) || !DIVIDE_AFTER_PUNCT.has(prev.value);
    if (prev.type === "ident") return REGEX_AFTER_WORD.has(prev.value);
    return false;
  };

  /** Tokens up to the end, or (inside a template substitution) up to and past its closing `}`. */
  function lex(inTemplate) {
    const out = [];
    const parens = []; // per open paren: does it hold the condition of an if/while/for/with?
    let condClose = false; // the last `)` closed such a condition
    let depth = 0;
    if (!inTemplate && src.startsWith("#!")) { const e = src.indexOf("\n"); i = e < 0 ? n : e; }
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10) { i++; continue; }
      if (c === 47) {
        const d = src.charCodeAt(i + 1);
        if (d === 47) {
          const e = src.indexOf("\n", i);
          i = e < 0 ? n : e;
          continue;
        }
        if (d === 42) {
          const e = src.indexOf("*/", i + 2);
          i = e < 0 ? n : e + 2;
          continue;
        }
        const prev = out[out.length - 1];
        const tagSlash = d === 62 && prev !== undefined && prev.type === "punct" && (prev.value === "}" || prev.value === ">");
        if (!tagSlash && regexAllowed(prev, condClose)) {
          const tok = readRegex();
          if (tok) { out.push(tok); continue; }
        }
        const v = d === 61 ? "/=" : "/";
        out.push(make("punct", v, i));
        i += v.length;
        continue;
      }
      if (c === 34 || c === 39) {
        const tok = readString(c);
        if (tok) out.push(tok);
        else i++;
        continue;
      }
      if (c === 96) { out.push(readTemplate()); continue; }
      if (isDigit(c) || (c === 46 && isDigit(src.charCodeAt(i + 1)))) { out.push(readNumber()); continue; }
      if (c < 128 ? isAsciiIdStart(c) || (c === 92 && src[i + 1] === "u") : ID_START.test(String.fromCodePoint(src.codePointAt(i)))) {
        out.push(readIdent());
        continue;
      }
      if (c === 35 && i + 1 < n && (isAsciiIdStart(src.charCodeAt(i + 1)) || src.charCodeAt(i + 1) >= 128)) {
        const start = i;
        i++;
        const tok = readIdent();
        tok.value = "#" + tok.value;
        if (withPos) tok.pos = start;
        out.push(tok);
        continue;
      }
      if (c >= 128 && SPACE.test(src[i])) { i++; continue; }
      if (c === 123) depth++;
      else if (c === 125) {
        if (inTemplate && depth === 0) { i++; return out; }
        depth--;
      }
      const ch = src[i];
      let v = ch;
      for (const p of PUNCT.get(ch) ?? []) {
        if (src.startsWith(p, i)) { v = p; break; }
      }
      if (v === "?." && isDigit(src.charCodeAt(i + 2))) v = "?";
      if (c < 32 || c === 11 || c === 12) { i++; continue; }
      if (v === "(") {
        const prev = out[out.length - 1];
        parens.push(prev !== undefined && prev.type === "ident" && COND_WORDS.has(prev.value));
      } else if (v === ")") condClose = parens.pop() ?? false;
      out.push(make("punct", v, i));
      i += v.length;
    }
    return out;
  }

  const tokens = lex(false);
  return { tokens, partial };
}
