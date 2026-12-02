// A restricted YAML reader for contract files (OpenAPI paths, methods, enums). No dependencies; Node 22+.
// readYamlLite(text) -> { value } | { error: { line, reason } }. It never throws and never guesses:
// anything outside the subset below is refused with the 1-based line of the original text.
//
// Supported: block mappings and block sequences (a sequence may sit at its key's indent), plain, single-quoted
// and double-quoted scalars, `#` comments (at line start or after whitespace, never inside quotes), one leading
// `---`, and flow `[a, b]` / `{a: b}` that open and close on one line.
// Scalars stay strings except `true`, `false`, `null`, `~` and integers (/^-?\d+$/). Quoted scalars and all keys
// stay strings. An empty document reads to null. Duplicate keys in one mapping are refused.
// Refused: anchors, aliases, tags, block scalars (`|`, `>`), multi-line flow collections or quoted strings,
// complex keys (`? `), further documents, tabs in indentation, inconsistent indentation, nesting deeper than
// MAX_DEPTH.

/** @typedef {{ line: number, reason: string }} YamlError */
/** @typedef {{ value: any } | { error: YamlError }} YamlResult */
/** @typedef {{ indent: number, text: string, line: number }} Entry */

const MAX_DEPTH = 100;

class YamlFail extends Error {
  constructor(line, reason) {
    super(reason);
    this.line = line;
    this.reason = reason;
  }
}

const fail = (line, reason) => {
  throw new YamlFail(line, reason);
};

/** Drop a trailing comment: `#` at index 0 or after whitespace, outside quotes. */
function stripComment(s) {
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const prev = i === 0 ? " " : s[i - 1];
    if (quote) {
      if (quote === '"' && c === "\\") i++;
      else if (c === quote && quote === "'" && s[i + 1] === "'") i++;
      else if (c === quote) quote = "";
    } else if ((c === '"' || c === "'") && /[\s[{,]/.test(prev)) {
      quote = c;
    } else if (c === "#" && /\s/.test(prev)) {
      return s.slice(0, i);
    }
  }
  return s;
}

/** @returns {Entry[]} the non-blank, comment-free lines with their indentation. */
function toEntries(text) {
  const entries = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let n = 0; n < lines.length; n++) {
    const body = stripComment(lines[n]).trimEnd();
    if (body.trim() === "") continue;
    const indent = body.length - body.trimStart().length;
    if (/^[ ]*\t/.test(body)) fail(n + 1, "Tabs are not allowed for indentation.");
    entries.push({ indent, text: body.slice(indent), line: n + 1 });
  }
  return entries;
}

function refuseIndicator(text, line) {
  const c = text[0];
  if (c === "&") fail(line, "Anchors are not supported.");
  if (c === "*") fail(line, "Aliases are not supported.");
  if (c === "!") fail(line, "Tags are not supported.");
  if (c === "|" || c === ">") fail(line, "Block scalars are not supported.");
  if (c === "@" || c === "`") fail(line, "A reserved indicator starts this value.");
  if (c === "?" && (text.length === 1 || text[1] === " ")) fail(line, "Complex keys are not supported.");
}

const ESCAPES = { 0: "\0", b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\" };

/** Read a quoted scalar starting at s[i]. @returns {[string, number]} the string and the index after it. */
function readQuoted(s, i, line) {
  const quote = s[i];
  let out = "";
  for (let j = i + 1; j < s.length; j++) {
    const c = s[j];
    if (quote === "'") {
      if (c !== "'") out += c;
      else if (s[j + 1] === "'") { out += "'"; j++; }
      else return [out, j + 1];
    } else if (c === '"') {
      return [out, j + 1];
    } else if (c === "\\") {
      const e = s[++j];
      if (e === undefined) break;
      if (e === "x" || e === "u") {
        const width = e === "x" ? 2 : 4;
        const hex = s.slice(j + 1, j + 1 + width);
        if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) fail(line, "A quoted string has an invalid escape.");
        out += String.fromCharCode(parseInt(hex, 16));
        j += width;
      } else if (Object.hasOwn(ESCAPES, e)) {
        out += ESCAPES[e];
      } else {
        fail(line, "A quoted string has an invalid escape.");
      }
    } else {
      out += c;
    }
  }
  return fail(line, "A quoted string is not closed on the same line.");
}

function plainScalar(text) {
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  if (/^-?\d+$/.test(text)) return Number(text) + 0;
  return text;
}

const skipSpaces = (s, i) => {
  while (i < s.length && /\s/.test(s[i])) i++;
  return i;
};

/** One flow node at s[i]. @returns {[any, number]} */
function readFlowNode(s, i, line, depth) {
  i = skipSpaces(s, i);
  if (i >= s.length) fail(line, "Multi-line flow collections are not supported.");
  const c = s[i];
  if (c === "[" || c === "{") return readFlow(s, i, line, depth + 1);
  if (c === '"' || c === "'") return readQuoted(s, i, line);
  refuseIndicator(s.slice(i), line);
  let j = i;
  while (j < s.length && !",]}".includes(s[j])) {
    if (s[j] === ":" && (j + 1 === s.length || /[\s,\]}]/.test(s[j + 1]))) fail(line, "A mapping value is not allowed here.");
    j++;
  }
  const text = s.slice(i, j).trim();
  if (text === "") fail(line, "A flow collection has an empty item.");
  return [plainScalar(text), j];
}

/** A flow sequence or mapping at s[i]. @returns {[any, number]} */
function readFlow(s, i, line, depth) {
  if (depth > MAX_DEPTH) fail(line, "Nesting is too deep.");
  const isMap = s[i] === "{";
  const close = isMap ? "}" : "]";
  const out = isMap ? {} : [];
  const seen = new Set();
  i++;
  for (;;) {
    i = skipSpaces(s, i);
    if (i >= s.length) fail(line, "Multi-line flow collections are not supported.");
    if (s[i] === close) return [out, i + 1];
    if (isMap) {
      let key;
      if (s[i] === '"' || s[i] === "'") {
        [key, i] = readQuoted(s, i, line);
      } else {
        refuseIndicator(s.slice(i), line);
        let j = i;
        while (j < s.length && !",}]".includes(s[j]) && !(s[j] === ":" && (j + 1 === s.length || /[\s,\]}]/.test(s[j + 1])))) j++;
        key = s.slice(i, j).trim();
        i = j;
      }
      i = skipSpaces(s, i);
      if (s[i] !== ":") fail(line, i >= s.length ? "Multi-line flow collections are not supported." : "A flow mapping key needs a value.");
      if (seen.has(key)) fail(line, `The key "${key}" appears twice in one mapping.`);
      seen.add(key);
      i = skipSpaces(s, i + 1);
      let value = null;
      if (i < s.length && s[i] !== "," && s[i] !== "}") [value, i] = readFlowNode(s, i, line, depth);
      setOwn(out, key, value);
    } else {
      let value;
      [value, i] = readFlowNode(s, i, line, depth);
      out.push(value);
    }
    i = skipSpaces(s, i);
    if (s[i] === ",") i++;
    else if (s[i] !== close) fail(line, i >= s.length ? "Multi-line flow collections are not supported." : `Expected "," or "${close}" in a flow collection.`);
  }
}

function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

/** A scalar or single-line flow value (text is trimmed and non-empty). */
function readInline(text, line) {
  const c = text[0];
  if (c === "[" || c === "{") {
    const [value, end] = readFlow(text, 0, line, 1);
    if (text.slice(end).trim() !== "") fail(line, "Unexpected text after a flow collection.");
    return value;
  }
  if (c === '"' || c === "'") {
    const [value, end] = readQuoted(text, 0, line);
    if (text.slice(end).trim() !== "") fail(line, "Unexpected text after a quoted value.");
    return value;
  }
  refuseIndicator(text, line);
  if (/:(\s|$)/.test(text)) fail(line, "A mapping value is not allowed here.");
  return plainScalar(text);
}

const isSeqItem = (text) => text === "-" || text.startsWith("- ");

/** Split `key: rest`. @returns {{ key: string, rest: string } | null} null when the line is not a mapping entry. */
function splitKey(text, line) {
  const c = text[0];
  if (c === "[" || c === "{") return null;
  if (c === '"' || c === "'") {
    let key, end;
    try {
      [key, end] = readQuoted(text, 0, line);
    } catch (e) {
      if (e instanceof YamlFail) return null;
      throw e;
    }
    const after = text.slice(end);
    const m = /^\s*:(\s|$)/.exec(after);
    return m ? { key, rest: after.slice(m[0].length).trim() } : null;
  }
  const m = /:(\s|$)/.exec(text);
  if (!m) return null;
  const key = text.slice(0, m.index).trimEnd();
  refuseIndicator(key === "" ? text : key, line);
  if (key === "") fail(line, "A mapping entry has an empty key.");
  return { key, rest: text.slice(m.index + 1).trim() };
}

/** @param {string} text @returns {YamlResult} */
export function readYamlLite(text) {
  if (typeof text !== "string") return { error: { line: 1, reason: "The input is not text." } };
  try {
    return { value: parse(text) };
  } catch (e) {
    if (e instanceof YamlFail) return { error: { line: e.line, reason: e.reason } };
    if (e instanceof RangeError) return { error: { line: 1, reason: "Nesting is too deep." } };
    return { error: { line: 1, reason: "The text could not be read." } };
  }
}

function parse(text) {
  const entries = toEntries(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  let pos = 0;

  if (entries.length && entries[0].text === "---" && entries[0].indent === 0) pos++;
  else if (entries.length && entries[0].text.startsWith("--- ") && entries[0].indent === 0) {
    fail(entries[0].line, "Content after the document marker is not supported.");
  }
  for (let k = pos; k < entries.length; k++) {
    const t = entries[k].text;
    if (entries[k].indent === 0 && (t === "---" || t.startsWith("--- "))) fail(entries[k].line, "Multiple documents are not supported.");
  }
  if (pos >= entries.length) return null;

  const child = (indent, depth) => {
    const next = entries[pos];
    if (next && next.indent > indent) return parseBlock(depth + 1);
    return null;
  };

  function parseBlock(depth) {
    if (depth > MAX_DEPTH) fail(entries[pos].line, "Nesting is too deep.");
    const e = entries[pos];
    if (isSeqItem(e.text)) return parseSeq(e.indent, depth);
    if (e.text === "?" || e.text.startsWith("? ")) fail(e.line, "Complex keys are not supported.");
    if (splitKey(e.text, e.line)) return parseMap(e.indent, depth);
    pos++;
    return readInline(e.text, e.line);
  }

  function parseMap(indent, depth) {
    const out = {};
    const seen = new Set();
    while (pos < entries.length) {
      const e = entries[pos];
      if (e.indent < indent) break;
      if (e.indent > indent || isSeqItem(e.text)) fail(e.line, "The indentation is inconsistent.");
      if (e.text === "?" || e.text.startsWith("? ")) fail(e.line, "Complex keys are not supported.");
      const kv = splitKey(e.text, e.line);
      if (!kv) fail(e.line, "Expected a key followed by a colon.");
      if (seen.has(kv.key)) fail(e.line, `The key "${kv.key}" appears twice in one mapping.`);
      seen.add(kv.key);
      pos++;
      let value;
      if (kv.rest !== "") {
        value = readInline(kv.rest, e.line);
      } else {
        const next = entries[pos];
        value = next && next.indent === indent && isSeqItem(next.text) ? parseSeq(indent, depth + 1) : child(indent, depth);
      }
      setOwn(out, kv.key, value);
    }
    return out;
  }

  function parseSeq(indent, depth) {
    const out = [];
    while (pos < entries.length) {
      const e = entries[pos];
      if (e.indent < indent) break;
      if (e.indent > indent) fail(e.line, "The indentation is inconsistent.");
      if (!isSeqItem(e.text)) break;
      const rest = e.text.slice(1).trimStart();
      if (rest === "") {
        pos++;
        out.push(child(indent, depth));
      } else {
        // The item's content starts at the column after "- "; read it as a block at that column.
        entries[pos] = { indent: indent + (e.text.length - rest.length), text: rest, line: e.line };
        out.push(parseBlock(depth + 1));
      }
    }
    return out;
  }

  const value = parseBlock(0);
  if (pos < entries.length) fail(entries[pos].line, "The indentation is inconsistent.");
  return value;
}
