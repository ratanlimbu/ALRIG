// Import specifier parsing (text only, no resolution). No dependencies; Node 22+.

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

/**
 * Literal specifiers of `import … from "x"`, `import "x"`, `export … from "x"`, `require("x")`
 * and `import("x")` (also with a template literal that has no substitution), in source order,
 * ignoring comments and other template literals.
 * @param {string} source
 * @returns {string[]}
 */
export function parseImportsText(source) {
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
  return [...found.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
}
