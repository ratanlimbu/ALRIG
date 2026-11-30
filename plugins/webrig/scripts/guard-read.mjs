// Read guard rules (design section 16): Read, Grep, Bash and PowerShell. Node 22+, no dependencies.
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { findProfile, findRepoRoot } from "./lib/lookup.mjs";
import { loadProfile } from "./lib/profile.mjs";
import { INLINE_SECRET_REGEXES, isSecretPath } from "./lib/secrets.mjs";
import { matchGlob, toPosix } from "./lib/glob.mjs";
import { listRepoFiles } from "./lib/files.mjs";

if (process.env.WEBRIG_TEST_THROW === "1") throw new Error("WEBRIG_TEST_THROW");

export const WALK_LIMIT = 20 * 1000;

const ALLOW = [["git", "check-ignore"], ["git", "rm", "--cached"], ["ls"], ["test-path"]];

const blockedText = (name) =>
  `Reading ${name} is blocked because it is a secret file. Use .env.example for variable names.`;
const searchText = (rel) =>
  `This search would include the secret file ${rel}. Narrow path or glob to exclude it.`;
const walkText = () =>
  `This search covers more than ${WALK_LIMIT.toLocaleString("en-US")} entries outside a git repository, too many to check for secret files. Narrow path or glob to search fewer files.`;

const lastSegment = (p) => toPosix(p).split("/").pop();
const inlineMatch = (name) => INLINE_SECRET_REGEXES.some((r) => r.test(name));

function real(p) {
  try { return realpathSync.native(p); } catch { return p; }
}

function statOf(p) {
  try { return statSync(p); } catch { return null; }
}

/** Secret options from the profile governing the target, or the cwd's profile. Never throws. */
function secretOptions(target, cwd) {
  try {
    const profilePath = findProfile(target) ?? (cwd !== target ? findProfile(cwd) : null);
    if (!profilePath) return {};
    const { profile } = loadProfile(profilePath);
    if (!profile) return {};
    const files = profile.secrets && Array.isArray(profile.secrets.files)
      ? profile.secrets.files.filter((g) => typeof g === "string" && g !== "")
      : [];
    if (!files.length) return {};
    const profileRepoRoot = resolve(dirname(profilePath), "..");
    const ws = typeof profile.workspaceRoot === "string" ? profile.workspaceRoot : ".";
    return { extraGlobs: files, workspaceRoot: resolve(profileRepoRoot, ws) };
  } catch {
    return {};
  }
}

/** Cheap over-approximation: could this basename be secret under the defaults or the extra globs? */
function makePrefilter(opts) {
  const tails = (opts.extraGlobs ?? []).map((g) => (g.includes("{") ? "**" : lastSegment(g)));
  const anyName = tails.some((s) => s.includes("**"));
  return (name) => anyName || inlineMatch(name) ||
    tails.some((s) => matchGlob(s, name, { caseInsensitive: true }));
}

function readDecision(input, opts) {
  const ti = input.tool_input ?? {};
  const raw = [ti.file_path, ti.notebook_path].find((v) => typeof v === "string" && v !== "");
  if (!raw) return { block: false };
  const abs = resolve(input.cwd, raw);
  return isSecretPath(abs, opts) ? { block: true, message: blockedText(basename(abs)) } : { block: false };
}

/** Every file under dir, depth first, with a cap on entries. Returns null past the cap. */
function walkDir(dir, rel, out, budget) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (--budget.left < 0) return null;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === ".git") continue;
      if (walkDir(resolve(dir, e.name), r, out, budget) === null) return null;
    } else {
      out.push(r);
    }
  }
  return out;
}

/** Candidate files (relative to root, POSIX) a Grep over the directory root would read. */
function grepCandidates(root) {
  const repoRoot = findRepoRoot(root);
  if (repoRoot) {
    const prefix = toPosix(relative(repoRoot, root));
    const under = prefix === "" ? (f) => f : (f) => (f.startsWith(prefix + "/") ? f.slice(prefix.length + 1) : null);
    const files = [];
    for (const f of listRepoFiles(repoRoot)) {
      const r = under(f);
      if (r !== null) files.push(r);
    }
    if (files.length) return files;
    // Nothing listed under it (an ignored directory searched explicitly): treat it like a plain directory.
  }
  return walkDir(root, "", [], { left: WALK_LIMIT });
}

function grepDecision(input, opts) {
  const ti = input.tool_input ?? {};
  const cwd = input.cwd;
  const root = real(resolve(cwd, typeof ti.path === "string" && ti.path !== "" ? ti.path : "."));
  const glob = typeof ti.glob === "string" && ti.glob !== "" ? ti.glob : null;
  const realCwd = real(cwd);
  const relCwd = (abs) => {
    const r = relative(realCwd, abs);
    return toPosix(r === "" || isAbsolute(r) ? abs : r);
  };

  // A glob that itself names a secret file.
  if (glob && (inlineMatch(lastSegment(glob)) || isSecretPath(resolve(root, glob), opts))) {
    return { block: true, message: searchText(glob) };
  }

  const st = statOf(root);
  if (!st || !st.isDirectory()) {
    return isSecretPath(root, opts) ? { block: true, message: searchText(relCwd(root)) } : { block: false };
  }

  const files = grepCandidates(root);
  if (files === null) return { block: true, message: walkText() };
  const globHasSlash = glob ? glob.includes("/") : false;
  const could = makePrefilter(opts);
  for (const f of files) {
    const name = lastSegment(f);
    if (glob && !matchGlob(glob, globHasSlash ? f : name, { caseInsensitive: true })) continue;
    if (!could(name)) continue;
    const abs = resolve(root, f);
    if (isSecretPath(abs, opts)) return { block: true, message: searchText(relCwd(abs)) };
  }
  return { block: false };
}

/** Split a shell command into segments on ; && || | and newlines (outside quotes). */
export function segmentsOf(command) {
  const out = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (c === ";" || c === "\n" || c === "\r" || c === "|" || (c === "&" && command[i + 1] === "&")) {
      out.push(cur);
      cur = "";
      if ((c === "|" || c === "&") && command[i + 1] === c) i++;
      continue;
    }
    cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Words of a segment, quotes removed; quoted text stays one word. */
function wordsOf(segment) {
  const words = [];
  let cur = "";
  let quote = null;
  let has = false;
  for (const c of segment) {
    if (quote) {
      if (c === quote) quote = null; else cur += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; continue; }
    if (/\s/.test(c)) {
      if (has || cur) words.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += c;
  }
  if (has || cur) words.push(cur);
  return words;
}

/** Tokens to test: quote-aware words, plain whitespace pieces, each also split on : = and redirections. */
export function tokensOf(segment) {
  const pieces = new Set([...wordsOf(segment), ...segment.split(/[\s"'`]+/)]);
  const out = new Set();
  for (const p of pieces) {
    if (!p) continue;
    out.add(p);
    for (const t of p.split(/[:=<>(){},`$&]+/)) if (t) out.add(t);
  }
  return [...out];
}

function allowlisted(segment) {
  if (/\$\(|`|<\(|>\(/.test(segment)) return false;
  const words = wordsOf(segment).map((w) => w.toLowerCase());
  return ALLOW.some((a) => a.every((w, i) => words[i] === w));
}

function shellDecision(input, opts) {
  const command = input.tool_input?.command;
  if (typeof command !== "string" || command === "") return { block: false };
  for (const seg of segmentsOf(command)) {
    if (allowlisted(seg)) continue;
    for (const tok of tokensOf(seg)) {
      const abs = resolve(input.cwd, tok);
      if (isSecretPath(abs, opts)) return { block: true, message: blockedText(lastSegment(tok) || basename(abs)) };
    }
  }
  return { block: false };
}

/** Inline-only decision for malformed input. */
function inlineDecision(input) {
  try {
    const ti = input?.tool_input ?? {};
    for (const v of [ti.file_path, ti.notebook_path, ti.path, ti.glob, ti.command]) {
      if (typeof v !== "string") continue;
      for (const t of v.split(/[\s"'`;|&<>()=:]+/)) {
        const name = t.split(/[\\/]/).pop();
        if (inlineMatch(name)) return { block: true, message: blockedText(name) };
      }
    }
  } catch { /* fall through */ }
  return { block: false };
}

/**
 * @param {{ cwd: string, tool_name: string, tool_input: object }} input
 * @returns {{ block: boolean, message?: string }}
 */
export function decideRead(input) {
  try {
    if (!input || typeof input !== "object" || typeof input.cwd !== "string" || input.cwd === "") {
      return inlineDecision(input);
    }
    const tool = input.tool_name;
    const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
    const cwd = resolve(input.cwd);
    const norm = { ...input, cwd, tool_input: ti };
    if (tool === "Read") {
      const p = [ti.file_path, ti.notebook_path].find((v) => typeof v === "string" && v !== "");
      return readDecision(norm, secretOptions(p ? resolve(cwd, p) : cwd, cwd));
    }
    if (tool === "Grep") {
      const root = resolve(cwd, typeof ti.path === "string" && ti.path !== "" ? ti.path : ".");
      return grepDecision(norm, secretOptions(root, cwd));
    }
    if (tool === "Bash" || tool === "PowerShell") {
      return shellDecision(norm, secretOptions(cwd, cwd));
    }
    return { block: false };
  } catch {
    return inlineDecision(input);
  }
}
