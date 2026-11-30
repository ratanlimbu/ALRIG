// Write guard rules (design sections 16 and 23.8): Edit, Write and NotebookEdit. Node 22+, no dependencies.
// It judges only what the edit introduces: a violation already in the file never blocks an unrelated edit.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, isAbsolute } from "node:path";
import { findProfile } from "./lib/lookup.mjs";
import { loadProfile, openWorkspace, parseRef } from "./lib/profile.mjs";
import { findSecrets, isSecretPath, INLINE_SECRET_REGEXES } from "./lib/secrets.mjs";
import { defaultCaseInsensitive, matchGlob, toPosix } from "./lib/glob.mjs";
import { SOURCE_EXTENSIONS, isSourceFile } from "./lib/files.mjs";
import { parseImportsText } from "./lib/imports.mjs";

if (process.env.WEBRIG_TEST_THROW === "1") throw new Error("WEBRIG_TEST_THROW");

const nonEmpty = (v) => typeof v === "string" && v !== "";
const asList = (v) => (Array.isArray(v) ? v.filter(nonEmpty) : nonEmpty(v) ? [v] : []);
const ci = defaultCaseInsensitive();
const keyOf = (p) => {
  const s = toPosix(p).replace(/\/+$/, "");
  return ci ? s.toLowerCase() : s;
};

const secretFileText = (name) =>
  `This edit writes to the secret file ${name}. Keep the value out of the repository and list the variable name in .env.example.`;
const secretText = (id) => `This edit writes a secret (${id}). Read it from configuration instead.`;
const withSource = (inv) => (nonEmpty(inv.source) ? `${inv.id} (${inv.source})` : `${inv.id}`);
const forbiddenText = (f, where) =>
  `This edit adds text that forbidden rule ${f.id} bans in ${where}. Remove it or change the rule.`;
const patternBanText = (inv, where) =>
  `This edit adds text that invariant ${withSource(inv)} bans in ${where}. Remove it or change the invariant.`;
const importBanText = (inv) =>
  `This edit adds an import of ${inv.module}, which invariant ${withSource(inv)} allows only in ${asList(inv.allowedIn).join(", ")}. Move the code there or change the invariant.`;
const callBanText = (inv) =>
  `This edit adds an import of ${inv.client}, which invariant ${withSource(inv)} bans in ${asList(inv.bannedIn).join(", ")}. Make the call outside those paths or change the invariant.`;

function real(p) {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

/** Real path of the nearest existing ancestor plus the non-existing remainder. */
function realish(p) {
  const abs = resolve(p);
  if (existsSync(abs)) return real(abs);
  const parent = dirname(abs);
  if (parent === abs) return abs;
  return join(realish(parent), basename(abs));
}

function readBefore(abs) {
  try { return readFileSync(abs, "utf8"); } catch { return ""; }
}

/** The file text after the tool call, from the text before it. */
function afterOf(tool, ti, before) {
  switch (tool) {
    case "Write":
      return typeof ti.content === "string" ? ti.content : before;
    case "NotebookEdit":
      return typeof ti.new_source === "string" ? before + "\n" + ti.new_source : before;
    case "Edit":
    case "MultiEdit": {
      const edits = Array.isArray(ti.edits) ? ti.edits : [ti];
      let text = before;
      for (const e of edits) text = applyEdit(text, e ?? {});
      return text;
    }
    default:
      return before;
  }
}

function applyEdit(text, e) {
  const { old_string: oldS, new_string: newS } = e;
  if (typeof oldS !== "string" || typeof newS !== "string") return text;
  // An empty old_string creates a file; on an existing file the tool refuses it.
  if (oldS === "") return text === "" ? newS : text;
  const at = text.indexOf(oldS);
  // Not found: the tool will fail, so nothing is introduced.
  if (at < 0) return text;
  if (e.replace_all === true) return text.split(oldS).join(newS);
  return text.slice(0, at) + newS + text.slice(at + oldS.length);
}

function secretCounts(text) {
  const counts = new Map();
  for (const { id } of findSecrets(text)) counts.set(id, (counts.get(id) ?? 0) + 1);
  return counts;
}

/** First secret pattern id with more matches after than before, or null. */
function newSecret(before, after) {
  const a = secretCounts(after);
  if (!a.size) return null;
  const b = secretCounts(before);
  for (const [id, n] of a) if (n > (b.get(id) ?? 0)) return id;
  return null;
}

/** Compiled global regex, or null when the pattern is not a valid JavaScript regular expression. */
function compile(pattern) {
  if (!nonEmpty(pattern)) return null;
  try { return new RegExp(pattern, "g"); } catch { return null; }
}

function countMatches(re, text) {
  re.lastIndex = 0;
  let n = 0;
  for (const _ of text.matchAll(re)) n++;
  return n;
}

const grows = (re, before, after) => countMatches(re, after) > countMatches(re, before);

/** Glob match, or the glob names a directory the path is under (as profile refs do). */
function globCovers(glob, rel) {
  const g = toPosix(glob).replace(/^\.\//, "").replace(/\/+$/, "");
  if (g === "" || g === ".") return true;
  if (matchGlob(g, rel, { caseInsensitive: ci })) return true;
  const a = ci ? g.toLowerCase() : g;
  const b = ci ? rel.toLowerCase() : rel;
  return b === a || b.startsWith(a + "/");
}

/** True when the target (repo, repo-relative path) is covered by one of the scope entries. */
function inScope(entries, repo, rel, { tiers }) {
  for (const entry of asList(entries)) {
    let ref = null;
    try { ref = parseRef(entry); } catch { ref = null; }
    if (ref) {
      if (ref.repoId === repo.id && globCovers(ref.glob, rel)) return true;
    } else if (tiers && repo.tiers.includes(entry)) {
      const sub = repo.tierPaths[entry];
      if (!nonEmpty(sub) || globCovers(sub, rel)) return true;
    }
  }
  return false;
}

/** The profiled repo whose root holds the target; the longest root wins. */
function repoOf(ws, target) {
  const t = keyOf(target);
  let best = null;
  for (const repo of ws.repos) {
    const r = keyOf(real(repo.root));
    if ((t === r || t.startsWith(r + "/")) && (!best || r.length > best.key.length)) best = { repo, key: r };
  }
  if (!best) return null;
  const rel = toPosix(target).slice(best.key.length).replace(/^\/+/, "");
  return { repo: best.repo, rel };
}

/** Absolute path a `repoId:path` ref names, or null when the repo is not in the profile. */
function refPath(ws, ref) {
  let p;
  try { p = parseRef(ref); } catch { return null; }
  const repo = ws.repos.find((r) => r.id === p.repoId);
  return repo ? join(real(repo.root), ...toPosix(p.glob).split("/").filter(Boolean)) : null;
}

const JS_TO_TS = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/** Keys of the files a relative specifier can name, by extension probing (no fs access). */
function candidates(fromFile, spec) {
  const base = resolve(dirname(fromFile), spec);
  const out = [base];
  for (const ext of SOURCE_EXTENSIONS) out.push(base + ext, join(base, "index" + ext));
  const lower = base.toLowerCase();
  for (const [js, tsList] of Object.entries(JS_TO_TS)) {
    if (lower.endsWith(js)) for (const ts of tsList) out.push(base.slice(0, -js.length) + ts);
  }
  return out.map(keyOf);
}

/** Keys a module path matches: as given, and with an extension or /index added when it has none. */
function moduleKeys(modulePath) {
  const out = new Set([keyOf(modulePath)]);
  if (!isSourceFile(modulePath)) {
    for (const ext of SOURCE_EXTENSIONS) {
      out.add(keyOf(modulePath + ext));
      out.add(keyOf(join(modulePath, "index" + ext)));
    }
  }
  return out;
}

const isRelative = (spec) => spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../");

function makeMatcher(ws, target, module) {
  const modulePath = module.includes(":") ? refPath(ws, module) : null;
  if (modulePath) {
    const keys = moduleKeys(modulePath);
    return (spec) => isRelative(spec) && candidates(target, spec).some((k) => keys.has(k));
  }
  return (spec) => spec === module || spec.startsWith(module + "/");
}

// ---------------------------------------------------------------- profile rules

function profileDecision(ws, target, before, after) {
  const owner = repoOf(ws, target);
  if (!owner) return null;
  const { repo, rel } = owner;
  const where = `${repo.id}:${rel}`;

  for (const f of Array.isArray(ws.profile.forbidden) ? ws.profile.forbidden : []) {
    if (!f || typeof f !== "object") continue;
    const re = compile(f.pattern);
    if (re && inScope(f.in, repo, rel, { tiers: true }) && grows(re, before, after)) {
      return { block: true, message: forbiddenText(f, where) };
    }
  }

  let imports = null;
  const importsOf = () => imports ?? (imports = { before: parseImportsText(before), after: parseImportsText(after) });
  const source = isSourceFile(rel);

  for (const inv of Array.isArray(ws.profile.invariants) ? ws.profile.invariants : []) {
    if (!inv || typeof inv !== "object") continue;
    if (inv.kind === "pattern-ban") {
      const re = compile(inv.pattern);
      if (re && inScope(inv.in, repo, rel, { tiers: true }) && !inScope(inv.exceptIn, repo, rel, { tiers: true }) &&
          grows(re, before, after)) {
        return { block: true, message: patternBanText(inv, where) };
      }
    } else if (inv.kind === "import-ban" && source && nonEmpty(inv.module)) {
      if (inScope(inv.allowedIn, repo, rel, { tiers: false })) continue;
      const hit = makeMatcher(ws, target, inv.module);
      const { before: b, after: a } = importsOf();
      if (a.some(hit) && !b.some(hit)) return { block: true, message: importBanText(inv) };
    } else if (inv.kind === "call-ban" && source && nonEmpty(inv.client)) {
      if (!inScope(inv.bannedIn, repo, rel, { tiers: false })) continue;
      const clientPath = refPath(ws, inv.client);
      if (!clientPath) continue;
      const keys = moduleKeys(clientPath);
      const hit = (spec) => isRelative(spec) && candidates(target, spec).some((k) => keys.has(k));
      const { before: b, after: a } = importsOf();
      if (a.some(hit) && !b.some(hit)) return { block: true, message: callBanText(inv) };
    }
  }
  return null;
}

// ---------------------------------------------------------------- entry

function secretOptions(profile, profilePath) {
  const files = profile.secrets && Array.isArray(profile.secrets.files) ? profile.secrets.files.filter(nonEmpty) : [];
  if (!files.length) return null;
  const profileRepoRoot = resolve(dirname(profilePath), "..");
  const ws = nonEmpty(profile.workspaceRoot) ? profile.workspaceRoot : ".";
  return { extraGlobs: files, workspaceRoot: resolve(profileRepoRoot, ws) };
}

/** Inline-only decision for malformed input: the shipped secret-file names. */
function inlineDecision(input) {
  try {
    const ti = input?.tool_input ?? {};
    for (const v of [ti.file_path, ti.notebook_path]) {
      if (!nonEmpty(v)) continue;
      const name = toPosix(v).split("/").pop();
      if (INLINE_SECRET_REGEXES.some((r) => r.test(name))) return { block: true, message: secretFileText(name) };
    }
  } catch { /* fall through */ }
  return { block: false };
}

/**
 * Decides one Edit, Write or NotebookEdit call. Malformed input gets the inline secret-name check.
 * An unexpected error in the secret rules propagates, so guard.mjs blocks (fail closed); an error
 * in the profile rules allows, because the secret rules have already passed.
 * @param {{ cwd: string, tool_name: string, tool_input: object }} input
 * @returns {{ block: boolean, message?: string }}
 */
export function decideWrite(input) {
  if (!input || typeof input !== "object" || !nonEmpty(input.cwd)) return inlineDecision(input);
  const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const raw = [ti.file_path, ti.notebook_path].find(nonEmpty);
  if (!raw) return { block: false };
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(input.cwd, raw);
  // AL is ALRIG's domain: never inspected.
  if (/\.al$/i.test(abs)) return { block: false };

  // Rule 1, shipped defaults: no profile needed.
  if (isSecretPath(abs)) return { block: true, message: secretFileText(basename(abs)) };

  // Rule 2: secret text the edit adds.
  const before = readBefore(abs);
  const after = afterOf(input.tool_name, ti, before);
  const id = newSecret(before, after);
  if (id) return { block: true, message: secretText(id) };

  // Rule 1 with the profile's secrets.files.
  const profilePath = findProfile(abs);
  if (!profilePath) return { block: false };
  const { profile } = loadProfile(profilePath);
  if (!profile) return { block: false };
  const opts = secretOptions(profile, profilePath);
  // A new file has no real path of its own: also test the real path of its nearest existing ancestor.
  if (opts && (isSecretPath(abs, opts) || isSecretPath(realish(abs), opts))) {
    return { block: true, message: secretFileText(basename(abs)) };
  }

  // Rules 3 to 6: forbidden patterns and direct invariants.
  if (after === before) return { block: false };
  const hasRules = (Array.isArray(profile.forbidden) && profile.forbidden.length) ||
    (Array.isArray(profile.invariants) && profile.invariants.length);
  if (!hasRules) return { block: false };
  try {
    const ws = openWorkspace(profilePath, profile);
    return profileDecision(ws, realish(abs), before, after) ?? { block: false };
  } catch {
    return { block: false };
  }
}
