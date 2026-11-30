// Write guard rules (design sections 16 and 23.8): Edit, Write and NotebookEdit. Node 22+, no dependencies.
// It judges only what the edit introduces: a violation already in the file never blocks an unrelated edit.
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve, isAbsolute } from "node:path";
import { findProfile } from "./lib/lookup.mjs";
import { loadProfile, openWorkspace, parseRef, validateRules } from "./lib/profile.mjs";
import { SECRET_PATTERNS, isSecretPath, realPathOf, INLINE_SECRET_REGEXES } from "./lib/secrets.mjs";
import { defaultCaseInsensitive, matchGlob, toPosix } from "./lib/glob.mjs";
import { SOURCE_EXTENSIONS, isSourceFile } from "./lib/files.mjs";
import { createResolver, parseImportsText } from "./lib/imports.mjs";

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
const importBanText = (inv) => {
  const allowed = asList(inv.allowedIn);
  return allowed.length
    ? `This edit adds an import of ${inv.module}, which invariant ${withSource(inv)} allows only in ${allowed.join(", ")}. Move the code there or change the invariant.`
    : `This edit adds an import of ${inv.module}, which invariant ${withSource(inv)} does not allow anywhere. Remove the import or change the invariant.`;
};
const profileText = (path, reason) =>
  `The WEBRIG profile ${path} cannot be applied (${reason}); fix it or run /webrig:scan.`;
const callBanText = (inv) =>
  `This edit adds an import of ${inv.client}, which invariant ${withSource(inv)} bans in ${asList(inv.bannedIn).join(", ")}. Make the call outside those paths or change the invariant.`;

function real(p) {
  try { return realpathSync.native(p); } catch { return resolve(p); }
}

/** Current file text with line endings normalised to LF (Edit matches old_string that way); "" when absent. */
function readBefore(abs) {
  try { return readFileSync(abs, "utf8").replace(/\r\n/g, "\n"); } catch { return ""; }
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
  // An empty old_string creates a file.
  if (oldS === "" && text === "") return newS;
  const at = oldS === "" ? -1 : text.indexOf(oldS);
  // Not found: the tool may still match in a way this guard cannot see, so fail closed and judge
  // new_string as if it were appended.
  if (at < 0) return text + "\n" + newS;
  if (e.replace_all === true) return text.split(oldS).join(newS);
  return text.slice(0, at) + newS + text.slice(at + oldS.length);
}

/** Multiset of secret matches, keyed by pattern id and matched text. Kept in memory only. */
function secretMatches(text) {
  const counts = new Map();
  for (const { id, regex } of SECRET_PATTERNS) {
    const flags = regex.flags.includes("g") ? regex.flags : regex.flags + "g";
    for (const m of text.matchAll(new RegExp(regex.source, flags))) {
      const k = id + "\0" + m[0];
      counts.set(k, (counts.get(k) ?? 0) + 1);
    }
  }
  return counts;
}

/**
 * Pattern id of the first secret match text that occurs more often after than before, or null.
 * A swapped value is a new match text, so it counts as added.
 */
function newSecret(before, after) {
  const a = secretMatches(after);
  if (!a.size) return null;
  const b = secretMatches(before);
  for (const [k, n] of a) if (n > (b.get(k) ?? 0)) return k.slice(0, k.indexOf("\0"));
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

/**
 * Matcher for import specifiers in the target that name the module: a `repoId:path` module by the
 * shared resolver (relative paths and tsconfig `paths`, never TypeScript itself on this path),
 * a package by its name or a subpath of it.
 */
function makeMatcher(ws, target, module, resolverOf, repoRoot) {
  const modulePath = module.includes(":") ? refPath(ws, module) : null;
  if (modulePath) return pathMatcher(target, modulePath, resolverOf, repoRoot);
  return (spec) => spec === module || spec.startsWith(module + "/");
}

/**
 * The disk resolver first; when it finds no file (the module may not exist yet), the same
 * candidates (extensions, /index, .js to .ts, tsconfig paths and baseUrl) probed against the
 * module's own keys, with no disk access.
 */
function pathMatcher(target, modulePath, resolverOf, repoRoot) {
  const keys = moduleKeys(modulePath);
  const resolveSpec = resolverOf();
  let byKeys = null;
  return (spec) => {
    const t = resolveSpec(spec, target);
    if (t.kind === "file") return keys.has(keyOf(t.path));
    byKeys ??= createResolver(repoRoot, null, { isFile: (p) => keys.has(keyOf(p)) });
    return byKeys(spec, target).kind === "file";
  };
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

  let resolver = null;
  const resolverOf = () => resolver ?? (resolver = createResolver(real(repo.root), null));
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
      const hit = makeMatcher(ws, target, inv.module, resolverOf, real(repo.root));
      const { before: b, after: a } = importsOf();
      if (a.some(hit) && !b.some(hit)) return { block: true, message: importBanText(inv) };
    } else if (inv.kind === "call-ban" && source && nonEmpty(inv.client)) {
      if (!inScope(inv.bannedIn, repo, rel, { tiers: false })) continue;
      const clientPath = refPath(ws, inv.client);
      if (!clientPath) continue;
      const hit = pathMatcher(target, clientPath, resolverOf, real(repo.root));
      const { before: b, after: a } = importsOf();
      if (a.some(hit) && !b.some(hit)) return { block: true, message: callBanText(inv) };
    }
  }
  return null;
}

// ---------------------------------------------------------------- entry

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Why the parsed profile cannot be applied by this guard, or null when its shape is usable. */
function profileProblem(profile) {
  if (profile.workspaceRoot !== undefined && profile.workspaceRoot !== null && typeof profile.workspaceRoot !== "string") {
    return "workspaceRoot must be a path";
  }
  if (profile.repos !== undefined && profile.repos !== null) {
    if (!Array.isArray(profile.repos)) return "repos must be a list";
    for (let i = 0; i < profile.repos.length; i++) {
      const r = profile.repos[i];
      if (!isObj(r) || !nonEmpty(r.id)) return `repos[${i}] needs an id`;
      if (r.path !== undefined && typeof r.path !== "string") return `repos[${i}].path must be a path`;
      if (r.tiers !== undefined && !Array.isArray(r.tiers)) return `repos[${i}].tiers must be a list`;
      if (r.tierPaths !== undefined && !isObj(r.tierPaths)) return `repos[${i}].tierPaths must be an object`;
    }
  }
  // Advisory problems (a missing source) never stop a rule, so they never block (section 9.1).
  const { blocking } = validateRules(profile);
  if (blocking.length) return blocking[0];
  if (!isObj(profile.secrets)) return "secrets must be an object";
  if (profile.secrets.files !== undefined && profile.secrets.files !== null && !Array.isArray(profile.secrets.files)) {
    return "secrets.files must be a list";
  }
  return null;
}

/** Short reason from a loadProfile error, without the profile path. */
function loadReason(error) {
  const e = String(error ?? "");
  if (/^No profile was found|cannot be read/.test(e)) return "it cannot be read";
  if (/^The profile is not a JSON object/.test(e)) return "it is not a JSON object";
  const m = /^The profile is (not valid JSON(?: at line \d+, column \d+)?)/.exec(e);
  return m ? m[1] : "it is not valid JSON";
}

function secretOptions(profile, profilePath) {
  const files = Array.isArray(profile.secrets.files) ? profile.secrets.files.filter(nonEmpty) : [];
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
 * Every failure blocks: an unexpected error in the secret rules propagates, so guard.mjs blocks;
 * a profile that cannot be parsed or applied blocks with a message naming it, except a write to
 * the profile file itself, so it can be repaired.
 * @param {{ cwd: string, tool_name: string, tool_input: object }} input
 * @returns {{ block: boolean, message?: string }}
 */
export function decideWrite(input) {
  if (!input || typeof input !== "object" || !nonEmpty(input.cwd)) return inlineDecision(input);
  const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const raw = input.tool_name === "NotebookEdit" ? ti.notebook_path : ti.file_path;
  if (!nonEmpty(raw)) return { block: false };
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(input.cwd, raw);
  // AL is ALRIG's domain: never inspected.
  if (/\.al$/i.test(abs)) return { block: false };

  // Rule 1, shipped defaults: no profile needed.
  if (isSecretPath(abs)) return { block: true, message: secretFileText(basename(abs)) };

  // Rule 2: secret text the edit adds.
  const before = readBefore(abs);
  const after = afterOf(input.tool_name, ti, before).replace(/\r\n/g, "\n");
  const id = newSecret(before, after);
  if (id) return { block: true, message: secretText(id) };

  // The governing profile; one that cannot be parsed or applied blocks every write but its own.
  const profilePath = findProfile(abs);
  if (!profilePath) return { block: false };
  const target = realPathOf(abs);
  const isProfile = keyOf(target) === keyOf(realPathOf(profilePath));
  const { profile, error } = loadProfile(profilePath);
  if (!profile) return isProfile ? { block: false } : { block: true, message: profileText(profilePath, loadReason(error)) };
  const problem = profileProblem(profile);
  if (problem) return isProfile ? { block: false } : { block: true, message: profileText(profilePath, problem) };

  // Rule 1 with the profile's secrets.files.
  const opts = secretOptions(profile, profilePath);
  if (opts && isSecretPath(abs, opts)) return { block: true, message: secretFileText(basename(abs)) };

  // Rules 3 to 6: forbidden patterns and direct invariants.
  if (after === before) return { block: false };
  if (!profile.forbidden.length && !profile.invariants.length) return { block: false };
  try {
    const ws = openWorkspace(profilePath, profile);
    return profileDecision(ws, target, before, after) ?? { block: false };
  } catch {
    return isProfile ? { block: false } : { block: true, message: profileText(profilePath, "an entry has an unexpected value") };
  }
}
