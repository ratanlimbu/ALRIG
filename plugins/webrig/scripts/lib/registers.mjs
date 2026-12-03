// Static register extractor (design section 5.4): decisions, risks, provisional items and phase
// items from architecture documents and an ADR folder. Node 22+, no dependencies.

const REGISTER_KEYS = ["decisions", "risks", "provisional", "phaseItems"];

const STATUS_WORDS = [
  ["accepted", ["accepted", "approved", "agreed", "decided", "adopted"]],
  ["proposed", ["proposed", "draft", "under review", "pending"]],
  ["superseded", ["superseded", "deprecated", "replaced", "retired"]],
  ["open", ["open", "active", "identified"]],
  ["closed", ["closed", "mitigated", "resolved", "done"]],
];
const SYNONYM = new Map(STATUS_WORDS.flatMap(([status, words]) => words.map((w) => [w, status])));
// Longest phrase first, so "under review" is read as a phrase.
const STATUS_START = new RegExp(`^(${[...SYNONYM.keys()].sort((a, b) => b.length - a.length).join("|")})\\b`);
// Names a status without mapping to one; the text is still reported.
const UNMAPPED_START = /^rejected\b/;

const plain = (s) => s.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();

/** The status a text names, by its leading word or phrase, case-insensitive; null for rejected and anything else. */
export function normaliseStatus(text) {
  const m = STATUS_START.exec(plain(String(text ?? "")).toLowerCase());
  return m ? SYNONYM.get(m[1]) : null;
}

const namesStatus = (text) => {
  const t = plain(text).toLowerCase();
  return STATUS_START.test(t) || UNMAPPED_START.test(t);
};

const firstToken = (s) => (s.trim().split(/\s+/)[0] ?? "").replace(/^[*_`]+|[*_`]+$/g, "").replace(/[:.]+$/, "");
const titleAfterToken = (s) => plain(s.trim().replace(/^\S+/, "").replace(/^\s*[:\-–—]+(\s+|$)/, ""));
const STATUS_LINE = /^\s*(?:[-*]\s*)?[*_]*Status[*_]*\s*:\s*[*_]*(.*?)[*_]*\s*$/i;

function safeCodePoint(n) {
  try { return String.fromCodePoint(n); } catch { return ""; }
}

function decodeEntities(s) {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

const stripHtml = (s) => decodeEntities(s.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();

const registersFor = (patterns, token) => Object.entries(patterns).filter(([, re]) => re.test(token)).map(([name]) => name);

const makeEntry = (register, id, title, statusText, line) => ({
  register, id, title, status: statusText === null ? null : normaliseStatus(statusText), statusText, line,
});

/** Entries of a table row's cells: the first cell is the id, the second the title, a later cell naming a status is the status. */
function rowEntries(cells, patterns, line) {
  const token = firstToken(cells[0] ?? "");
  const statusText = cells.slice(2).map(plain).find(namesStatus) ?? null;
  return registersFor(patterns, token).map((r) => makeEntry(r, token, plain(cells[1] ?? ""), statusText, line));
}

function markdownEntries(text, patterns) {
  const out = [];
  let fenced = false;
  let open = []; // entries of the current heading still waiting for a Status line
  text.split(/\r?\n/).forEach((raw, i) => {
    if (/^\s{0,3}(```|~~~)/.test(raw)) { fenced = !fenced; return; }
    if (fenced) return;
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(raw);
    if (h) {
      const token = firstToken(h[1]);
      open = registersFor(patterns, token).map((r) => makeEntry(r, token, titleAfterToken(h[1]), null, i + 1));
      out.push(...open);
      return;
    }
    const row = /^\s*\|(.*)$/.exec(raw);
    if (row) {
      open = [];
      if (/^[\s|:-]+$/.test(row[1])) return;
      const cells = row[1].replace(/\|\s*$/, "").split("|").map((c) => c.trim());
      out.push(...rowEntries(cells, patterns, i + 1));
      return;
    }
    const s = STATUS_LINE.exec(raw);
    if (s && open.length) {
      for (const e of open) { e.statusText = s[1]; e.status = normaliseStatus(s[1]); }
      open = [];
    }
  });
  return out;
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

function htmlEntries(text, patterns) {
  const found = [];
  let skipped = 0;
  const headings = [...text.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)];
  headings.forEach((m, k) => {
    const inner = stripHtml(m[2]);
    const token = firstToken(inner);
    const matches = registersFor(patterns, token);
    if (!matches.length) return;
    const after = text.slice(m.index + m[0].length, headings[k + 1]?.index ?? text.length);
    const lines = decodeEntities(after.replace(/<\/?(br|p|li|div|tr|ul|ol)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, " ")).split("\n");
    const s = lines.map((l) => STATUS_LINE.exec(l.replace(/\s+/g, " ").trim())).find(Boolean);
    for (const r of matches) {
      found.push({ at: m.index, entry: makeEntry(r, token, titleAfterToken(inner), s ? s[1] : null, lineOf(text, m.index)) });
    }
  });
  for (const m of text.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
    const cells = [...m[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)(?=<\/t[dh]\s*>|<t[dh]\b|$)/gi)].map((c) => stripHtml(c[1]));
    if (!cells.length) { skipped++; continue; }
    for (const entry of rowEntries(cells, patterns, lineOf(text, m.index))) found.push({ at: m.index, entry });
  }
  return { entries: found.sort((a, b) => a.at - b.at).map((f) => f.entry), skipped };
}

/**
 * Entries of a Markdown or HTML text, in document order. An entry is a heading or table row whose
 * first token matches a register's pattern.
 * @param {string} text
 * @param {{ html: boolean, patterns: Record<string, RegExp> }} opts
 * @returns {{ entries: object[], skipped: number }}
 */
export function entriesFromText(text, { html, patterns }) {
  return html ? htmlEntries(text, patterns) : { entries: markdownEntries(text, patterns), skipped: 0 };
}

/** The entry an ADR file holds: id from the file name, title from the first heading, status from a Status line. With no pattern the id is ADR-NNNN; null when the id fits the pattern. */
export function adrEntry(fileName, text, decisionsPattern) {
  const digits = /^(\d+)(?=[-_.\s])/.exec(fileName)?.[1];
  if (!digits) return null;
  const id = decisionsPattern ? [`ADR-${digits}`, digits].find((c) => decisionsPattern.test(c)) : `ADR-${digits}`;
  if (!id) return null;
  const lines = String(text).split(/\r?\n/);
  const heading = lines.map((l) => /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(l)).find((m) => m && m[1] !== "");
  let statusText = null;
  for (let i = 0; i < lines.length && statusText === null; i++) {
    const s = STATUS_LINE.exec(lines[i]);
    if (s && s[1]) statusText = s[1];
    else if (/^\s{0,3}#{1,6}\s+Status\s*#*\s*$/i.test(lines[i])) {
      const next = lines.slice(i + 1).find((l) => l.trim() !== "");
      if (next !== undefined && !/^\s{0,3}#/.test(next)) statusText = plain(next);
    }
  }
  return makeEntry("decisions", id, heading ? plain(heading[1]) : "", statusText, 1);
}

const toRegExp = (src) => {
  if (typeof src !== "string" || src === "") return null;
  try { return new RegExp(src); } catch { return null; }
};

/**
 * Registers of a workspace, read through the scan state's secret-gated files. Each entry is
 * { register, id, title, status, statusText, source, line }, `source` being `repoId:path`.
 * `skipped` counts what could not be read per source file (`repoId:path`); files with none are left out.
 * @returns {{ registers: Record<string, object[]>, skipped: Record<string, number> }}
 */
export function extractRegisters(ws, st) {
  const arch = ws.profile?.architecture ?? {};
  const registers = Object.fromEntries(REGISTER_KEYS.map((k) => [k, []]));
  const skipped = {};
  const patterns = {};
  for (const k of REGISTER_KEYS) {
    const re = toRegExp(arch.registers?.[k]);
    if (re) patterns[k] = re;
  }
  const skip = (key, n) => { if (n) skipped[key] = (skipped[key] ?? 0) + n; };
  const texts = new Map();
  /** The text of a file once per run, through the secret gate; both passes share it. */
  const textOf = (repo, rel, key) => {
    if (!texts.has(key)) texts.set(key, st.readSource(repo, rel));
    return texts.get(key);
  };
  /** A reader for one pass: each file once in that pass, as { key, text }; null when read already or unreadable. */
  const passReader = () => {
    const seen = new Set();
    return (repo, rel) => {
      const key = `${repo.id}:${rel}`;
      if (seen.has(key)) return null;
      seen.add(key);
      const text = textOf(repo, rel, key);
      return text === null ? null : { key, text };
    };
  };
  const listed = new Set();
  /** Adds an entry with its source (repoId:path), once per register, id and source. */
  const add = ({ line, ...entry }, source) => {
    const k = `${entry.register}\u0000${entry.id}\u0000${source}`;
    if (listed.has(k)) return;
    listed.add(k);
    registers[entry.register].push({ ...entry, source, line });
  };

  let read = passReader();
  for (const src of Array.isArray(arch.sources) ? arch.sources : []) {
    const ref = st.refFiles(typeof src?.path === "string" ? src.path : "");
    if (!ref?.repo) continue;
    for (const rel of ref.files) {
      if (!/\.(md|markdown|html?)$/i.test(rel)) continue;
      const doc = read(ref.repo, rel);
      if (!doc) continue;
      const { entries, skipped: n } = entriesFromText(doc.text, { html: /\.html?$/i.test(rel), patterns });
      for (const e of entries) add(e, doc.key);
      skip(doc.key, n);
    }
  }

  // An ADR file that is also a source is read again here: a source pass that found no entry in it
  // must not hide its decision.
  read = passReader();
  if (typeof arch.adrDir === "string" && arch.adrDir !== "") {
    const ref = st.refFiles(arch.adrDir);
    for (const rel of ref?.repo ? ref.files : []) {
      if (!/\.md$/i.test(rel)) continue;
      const doc = read(ref.repo, rel);
      if (!doc) continue;
      const entry = adrEntry(rel.slice(rel.lastIndexOf("/") + 1), doc.text, patterns.decisions ?? null);
      if (entry) add(entry, doc.key);
      else skip(doc.key, 1);
    }
  }
  return { registers, skipped };
}

/** Text of a document's first heading, or null (used to recognise an architecture document). */
export function firstHeading(text, html) {
  if (html) {
    const m = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i.exec(text);
    return m ? stripHtml(m[2]) : null;
  }
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s{0,3}(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) return h[1];
  }
  return null;
}
