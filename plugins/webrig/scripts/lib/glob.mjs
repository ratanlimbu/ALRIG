// Glob matcher for the WEBRIG profile dialect: `*`, `**`, `?`, `{a,b}`.
// No negation and no character classes; `[` and `]` are literals.
// Paths are repo-relative and POSIX. Node 22+, no dependencies.

/** @returns {string} */
export function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

/** Case-insensitive matching is the default on Windows and macOS. */
export function defaultCaseInsensitive() {
  return process.platform === "win32" || process.platform === "darwin";
}

const cache = new Map();

/** Escape regex metacharacters so the text matches literally. */
function escapeLiteral(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Index of the `}` closing the `{` at `open`, or -1 when unmatched. */
function closingBrace(src, open) {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Split brace contents at top-level commas only. */
function splitAlternatives(body) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "{") depth++;
    else if (body[i] === "}") depth--;
    else if (body[i] === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts;
}

/** Translate a glob fragment to regex source (unanchored). */
function translate(src) {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "/" && src.startsWith("/**", i) && i + 3 === src.length) {
      // Trailing /** matches the directory itself and anything below it.
      out += "(?:/.*)?";
      break;
    }
    if (c === "*" && src[i + 1] === "*") {
      const segmentStart = i === 0 || src[i - 1] === "/";
      if (segmentStart && src[i + 2] === "/") {
        // **/ matches zero or more directories.
        out += "(?:.*/)?";
        i += 3;
        continue;
      }
      if (segmentStart && i + 2 === src.length) {
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 2;
      continue;
    }
    if (c === "*") {
      out += "[^/]*";
      i++;
      continue;
    }
    if (c === "?") {
      out += "[^/]";
      i++;
      continue;
    }
    if (c === "{") {
      const close = closingBrace(src, i);
      if (close !== -1) {
        const alternatives = splitAlternatives(src.slice(i + 1, close));
        out += "(?:" + alternatives.map(translate).join("|") + ")";
        i = close + 1;
        continue;
      }
    }
    out += escapeLiteral(c);
    i++;
  }
  return out;
}

/**
 * Compile a profile glob to an anchored RegExp. Compiled expressions are cached.
 * @param {string} pattern
 * @param {{ caseInsensitive?: boolean }} [opts]
 * @returns {RegExp}
 */
export function compileGlob(pattern, opts = {}) {
  const normalised = toPosix(pattern);
  const caseInsensitive = opts.caseInsensitive ?? defaultCaseInsensitive();
  const key = (caseInsensitive ? "i:" : "s:") + normalised;
  let re = cache.get(key);
  if (!re) {
    re = new RegExp("^" + translate(normalised) + "$", caseInsensitive ? "i" : "");
    cache.set(key, re);
  }
  return re;
}

/**
 * True when the repo-relative path matches the glob.
 * @param {string} pattern
 * @param {string} relPath
 * @param {{ caseInsensitive?: boolean }} [opts]
 * @returns {boolean}
 */
export function matchGlob(pattern, relPath, opts = {}) {
  return compileGlob(pattern, opts).test(toPosix(relPath));
}

/**
 * True when the path matches at least one of the globs.
 * @param {string[]} patterns
 * @param {string} relPath
 * @param {{ caseInsensitive?: boolean }} [opts]
 * @returns {boolean}
 */
export function matchAny(patterns, relPath, opts = {}) {
  return patterns.some((pattern) => matchGlob(pattern, relPath, opts));
}

/**
 * The literal leading segments of a glob, before the first segment that
 * contains `*`, `?` or `{`. Used to list candidate files cheaply.
 * @param {string} pattern
 * @returns {string}
 */
export function globBase(pattern) {
  const literal = [];
  for (const segment of toPosix(pattern).split("/")) {
    if (/[*?{]/.test(segment)) break;
    literal.push(segment);
  }
  return literal.join("/");
}
