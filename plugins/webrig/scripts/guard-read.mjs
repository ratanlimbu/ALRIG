// Read guard rules (design section 16): Read, Grep, Bash and PowerShell. Node 22+, no dependencies.
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { findProfile, findRepoRoot, naturalMapper, noticeOnce } from "./lib/lookup.mjs";
import { loadProfile, profileErrorReason, workspaceRootOf } from "./lib/profile.mjs";
import { INLINE_SECRET_REGEXES, isSecretPath, pathForms, realPathOf, windowsPath, secretOptions as profileSecretOptions } from "./lib/secrets.mjs";
import { matchGlob, toPosix } from "./lib/glob.mjs";
// files.mjs loads child_process on first use only, so Read and shell calls never pay for it.
import { listGitlinks, listRepoFiles } from "./lib/files.mjs";

if (process.env.WEBRIG_TEST_THROW === "1") throw new Error("WEBRIG_TEST_THROW");

export const WALK_LIMIT = 20 * 1000;
const MAX_NESTING = 16;

const ALLOW = [["git", "check-ignore"], ["git", "rm", "--cached"], ["ls"], ["test-path"]];

const blockedText = (name) =>
  `Reading ${name} is blocked because it is a secret file. Use .env.example for variable names.`;
const profileNotice = (path, reason) =>
  `The WEBRIG profile ${path} cannot be read (${reason}), so only the shipped secret-file names are blocked; fix it or run /webrig:scan.`;
const searchText = (rel) =>
  `This search would include ${rel}, which is a secret file. Narrow path or glob to exclude it.`;
const walkText = () =>
  `This search covers more than ${WALK_LIMIT.toLocaleString("en-US")} entries outside a git repository, too many to check for secret files. Narrow path or glob to search fewer files.`;

const lastSegment = (p) => toPosix(p).split("/").pop();
const inlineMatch = (name) => INLINE_SECRET_REGEXES.some((r) => r.test(name));
const nonEmpty = (v) => typeof v === "string" && v !== "";

function real(p) {
  try { return realpathSync.native(p); } catch { return p; }
}

function statOf(p) {
  try { return statSync(p); } catch { return null; }
}

/** A one-time notice about the governing profile, set by secretOptions for decideRead to return. */
let pendingNotice = null;

/**
 * Secret options from the profile governing the first target that finds one. Never throws: once
 * the options anchored where the profile was read are built, an error returns those.
 */
function secretOptions(...targets) {
  let runtime = {};
  try {
    let profilePath = null;
    for (const t of targets) {
      profilePath = findProfile(t);
      if (profilePath) break;
    }
    if (!profilePath) return {};
    const { profile, error } = loadProfile(profilePath);
    if (!profile) {
      if (noticeOnce(profilePath, "read")) pendingNotice = profileNotice(profilePath, profileErrorReason(error));
      return {};
    }
    const runtimeRoot = workspaceRootOf(profilePath, profile);
    runtime = profileSecretOptions(profile, runtimeRoot) ?? {};
    if (!runtime.extraGlobs) return runtime;
    // Anchored where the profile sits naturally (the main checkout, from a linked worktree) and,
    // so that a natural location resolved wrongly never fails open, where it was read.
    return profileSecretOptions(profile, workspaceRootOf(naturalMapper(profilePath)(profilePath), profile), runtimeRoot);
  } catch {
    return runtime;
  }
}

/**
 * isSecretPath with the profile's globs also matched at the path's natural location: a file in a
 * linked git worktree is judged as the same file in its main checkout. `natural` is
 * naturalMapper(abs). With `viaReal`, an existing target is also judged by what it opens, at that
 * file's own natural location (realNatural).
 */
function isProfiledSecret(abs, opts, natural, viaReal = false) {
  if (isSecretPath(abs, opts)) return true;
  if (!opts.extraGlobs) return false;
  const n = natural(abs);
  if (n !== abs && isSecretPath(n, opts)) return true;
  if (!viaReal) return false;
  const r = realNatural(abs, opts);
  return r !== null && r !== n && isSecretPath(r, opts);
}

/**
 * For a target that exists, the file it opens (as Windows opens it: windowsPath) at its own
 * natural location, so a symlink or an 8.3 short name that exists only in a linked worktree is
 * mapped by the file it reaches, not by its typed path. Null for a missing target, when the real
 * path is the path itself (its natural location is then the one isProfiledSecret checks), or when
 * no glob could match the real name (mapping keeps the name; makePrefilter).
 */
function realNatural(abs, opts) {
  const opened = windowsPath(abs);
  if (!existsSync(opened)) return null;
  const r = realPathOf(opened);
  if (r === abs || !makePrefilter(opts)(lastSegment(windowsPath(r)))) return null;
  return naturalMapper(r)(r);
}

/** Cheap over-approximation: could this basename be secret under the defaults or the extra globs? */
function makePrefilter(opts) {
  const tails = (opts.extraGlobs ?? []).map((g) => (g.includes("{") ? "**" : lastSegment(g)));
  const anyName = tails.some((s) => s.includes("**"));
  return (name) => anyName || inlineMatch(name) ||
    tails.some((s) => matchGlob(s, name, { caseInsensitive: true }));
}

/**
 * The first blocking decision for the forms of a path argument (pathForms: as given and, on win32,
 * its MSYS-style reading), else an allow.
 */
function firstBlock(forms, decide) {
  for (const abs of forms) {
    const d = decide(abs);
    if (d.block) return d;
  }
  return { block: false };
}

// ---------------------------------------------------------------- Read

function readDecision(cwd, ti) {
  const raw = [ti.file_path, ti.notebook_path].find(nonEmpty);
  if (!raw) return { block: false };
  return firstBlock(pathForms(cwd, raw), (abs) => readOne(cwd, abs));
}

function readOne(cwd, abs) {
  const hit = { block: true, message: blockedText(basename(abs)) };
  // Shipped defaults first: a default secret blocks without loading any profile.
  if (isSecretPath(abs)) return hit;
  // The target's profile, or the session's (cwd) profile for a file outside every profiled repo.
  const opts = secretOptions(abs, cwd);
  return opts.extraGlobs && isProfiledSecret(abs, opts, naturalMapper(abs), true) ? hit : { block: false };
}

// ---------------------------------------------------------------- Grep

/** Every file under dir, depth first, sharing an entry budget. Returns null past the budget. */
function walkDir(dir, rel, out, budget) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (--budget.left < 0) return null;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (e.name === ".git") continue;
      if (walkDir(join(dir, e.name), r, out, budget) === null) return null;
    } else {
      out.push(r);
    }
  }
  return out;
}

/**
 * Files of the repo at repoRoot under prefix (repo-relative, POSIX), descending into nested repos:
 * an untracked nested repo is listed as `dir/`, a submodule or embedded repo as a gitlink.
 * Each nested repo applies its own ignore rules. Returns null when a walk exceeds the budget.
 */
function repoTree(repoRoot, prefix, budget, depth) {
  const links = new Set(listGitlinks(repoRoot));
  const inScope = (f) => prefix === "" || f === prefix || f.startsWith(prefix + "/");
  const out = [];
  for (const entry of listRepoFiles(repoRoot)) {
    const f = entry.replace(/\/+$/, "");
    if (!f || !inScope(f)) continue;
    if (entry.endsWith("/") || links.has(f)) {
      const sub = join(repoRoot, f);
      const inner = existsSync(join(sub, ".git")) && depth < MAX_NESTING
        ? repoTree(sub, "", budget, depth + 1)
        : walkDir(sub, "", [], budget);
      if (inner === null) return null;
      for (const g of inner) out.push(`${f}/${g}`);
    } else {
      out.push(f);
    }
  }
  return out;
}

/** Candidate files (relative to root, POSIX) a Grep over the directory root would read; null past the walk budget. */
function grepCandidates(root) {
  const budget = { left: WALK_LIMIT };
  const repoRoot = findRepoRoot(root);
  if (repoRoot) {
    const prefix = toPosix(relative(repoRoot, root));
    const listed = repoTree(repoRoot, prefix, budget, 0);
    if (listed === null) return null;
    if (listed.length) return prefix === "" ? listed : listed.map((f) => f.slice(prefix.length + 1)).filter(Boolean);
    // Nothing listed under it (an ignored directory searched explicitly): treat it like a plain directory.
  }
  return walkDir(root, "", [], budget);
}

function grepDecision(cwd, ti) {
  return firstBlock(pathForms(cwd, nonEmpty(ti.path) ? ti.path : "."), (given) => grepOne(cwd, ti, given));
}

function grepOne(cwd, ti, given) {
  const root = real(given);
  const opts = secretOptions(root);
  const natural = opts.extraGlobs ? naturalMapper(root) : (p) => p;
  // A path that is a symlink: the name as given counts as well as the real target.
  if (given !== root && (isSecretPath(given) || isProfiledSecret(given, opts, naturalMapper(given)))) {
    return { block: true, message: searchText(toPosix(nonEmpty(ti.path) ? ti.path : given)) };
  }
  const glob = nonEmpty(ti.glob) ? ti.glob : null;
  // ripgrep reads `!pattern` as "everything except pattern".
  const negated = glob !== null && glob.startsWith("!");
  const pattern = negated ? glob.slice(1) : glob;
  const realCwd = real(cwd);
  const relCwd = (abs) => {
    const r = relative(realCwd, abs);
    return toPosix(r === "" || isAbsolute(r) ? abs : r);
  };

  // A glob that itself names a secret file.
  if (glob && !negated && (inlineMatch(lastSegment(glob)) || isProfiledSecret(resolve(root, glob), opts, natural))) {
    return { block: true, message: searchText(glob) };
  }

  const st = statOf(root);
  // ripgrep opens a path as Windows does (trailing dots and spaces dropped) and Node does not, so
  // a root that does not exist as given is also judged as the one Windows opens (win32 only).
  const opened = st ? root : windowsPath(root);
  if (opened !== root) {
    const d = grepOne(cwd, ti, opened);
    if (d.block) return d;
  }
  if (!st || !st.isDirectory()) {
    return isProfiledSecret(root, opts, natural, true) ? { block: true, message: searchText(relCwd(root)) } : { block: false };
  }

  const files = grepCandidates(root);
  if (files === null) return { block: true, message: walkText() };
  const globHasSlash = pattern ? pattern.includes("/") : false;
  const selected = (f, name) => {
    if (!pattern) return true;
    return matchGlob(pattern, globHasSlash ? f : name, { caseInsensitive: true }) !== negated;
  };
  const could = makePrefilter(opts);
  for (const f of files) {
    const name = lastSegment(f);
    if (!selected(f, name) || !could(name)) continue;
    const abs = resolve(root, f);
    if (isProfiledSecret(abs, opts, natural)) return { block: true, message: searchText(relCwd(abs)) };
  }
  return { block: false };
}

// ---------------------------------------------------------------- Bash and PowerShell

/** Split a shell command into segments on ; & && || | and newlines (outside quotes). */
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
    if (c === ";" || c === "\n" || c === "\r" || c === "|" || c === "&") {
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

/**
 * Tokens to test, finest first: for the segment as written and with escape characters (backtick,
 * backslash) removed, the quote-aware words and plain whitespace pieces, each also split on
 * `: = < > ( ) { } , $ &` and backtick.
 */
export function tokensOf(segment) {
  const fine = new Set();
  const whole = new Set();
  for (const variant of new Set([segment, segment.replace(/`/g, ""), segment.replace(/\\/g, "")])) {
    for (const p of [...wordsOf(variant), ...variant.split(/[\s"'`]+/)]) {
      if (!p) continue;
      for (const t of p.split(/[:=<>(){},`$&]+/)) if (t) fine.add(t);
      whole.add(p);
    }
  }
  return [...new Set([...fine, ...whole])];
}

// Any of these makes a command more than one simple invocation with plain arguments.
const NOT_SIMPLE = /[&|;\r\n<>()${}`]/;

/** A segment that cannot reveal content: the whole command is one allowlisted invocation with plain arguments. */
function allowlisted(segment, command) {
  if (NOT_SIMPLE.test(command)) return false;
  const words = wordsOf(segment).map((w) => w.toLowerCase());
  if (words[0] === "git" && words[1] === "check-ignore" && words.some((w) => w.startsWith("--stdin"))) return false;
  return ALLOW.some((a) => a.every((w, i) => words[i] === w));
}

function shellDecision(cwd, ti) {
  const command = ti.command;
  if (!nonEmpty(command)) return { block: false };
  const tokens = [];
  for (const seg of segmentsOf(command)) {
    if (!allowlisted(seg, command)) tokens.push(...tokensOf(seg));
  }
  // With the profile, a path is judged as given, mapped through the session's worktree, and at
  // its own natural location as Read judges it: a path into a linked worktree maps to that
  // worktree's main checkout, whichever checkout the session is in. The last step runs only for
  // a name the profile's globs could match (mapping keeps the name), with one mapper per folder.
  let could = null;
  const mappers = new Map();
  const ownNatural = (abs) => {
    const st = statOf(abs);
    const start = st && st.isDirectory() ? abs : dirname(abs);
    let m = mappers.get(start);
    if (!m) mappers.set(start, (m = naturalMapper(start)));
    return m(abs);
  };
  const profiledSecret = (abs, opts, natural) => {
    if (isSecretPath(abs, opts)) return true;
    const viaCwd = natural(abs);
    if (viaCwd !== abs && isSecretPath(viaCwd, opts)) return true;
    could ??= makePrefilter(opts);
    // Judged as Windows opens it (trailing dots and spaces dropped; Node does not drop them): the
    // name as typed, or the name it resolves to (a symlink, an 8.3 short name), could match. Only
    // a path that exists can resolve to another name, so only one is resolved.
    const opened = windowsPath(abs);
    const real = existsSync(opened) ? realPathOf(opened) : null;
    if (!could(lastSegment(opened)) && !(real !== null && could(lastSegment(windowsPath(real))))) return false;
    const own = ownNatural(abs);
    if (own !== abs && own !== viaCwd && isSecretPath(own, opts)) return true;
    // The file it opens, at that file's own natural location: a symlink or an 8.3 short name that
    // exists only in a linked worktree maps by what it reaches.
    if (real === null) return false;
    const realOwn = ownNatural(real);
    return realOwn !== real && realOwn !== own && realOwn !== viaCwd && isSecretPath(realOwn, opts);
  };
  const check = (opts, natural) => {
    for (const tok of tokens) {
      for (const abs of pathForms(cwd, tok)) {
        if (natural ? profiledSecret(abs, opts, natural) : isSecretPath(abs, opts)) {
          return { block: true, message: blockedText(lastSegment(tok) || tok) };
        }
      }
    }
    return null;
  };
  // Shipped defaults first; the profile is loaded only when they allow.
  const byDefault = check(undefined, null);
  if (byDefault) return byDefault;
  const opts = secretOptions(cwd);
  return (opts.extraGlobs && check(opts, naturalMapper(cwd))) || { block: false };
}

// ---------------------------------------------------------------- Entry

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
 * @returns {{ block: boolean, message?: string, notice?: string }} `notice`, on an allowed call,
 *   says once per profile version that the profile cannot be read; on a blocked call the same
 *   text follows the block message after a blank line
 */
export function decideRead(input) {
  pendingNotice = null;
  try {
    if (!input || typeof input !== "object" || !nonEmpty(input.cwd)) return inlineDecision(input);
    const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
    const cwd = resolve(input.cwd);
    let d;
    switch (input.tool_name) {
      case "Read": d = readDecision(cwd, ti); break;
      case "Grep": d = grepDecision(cwd, ti); break;
      case "Bash":
      case "PowerShell": d = shellDecision(cwd, ti); break;
      default: d = { block: false };
    }
    if (!pendingNotice) return d;
    // A notice already recorded as shown goes out with the block, or it would be lost.
    return d.block ? { ...d, message: `${d.message}\n\n${pendingNotice}` } : { ...d, notice: pendingNotice };
  } catch {
    return inlineDecision(input);
  }
}
