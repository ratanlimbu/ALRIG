// Write guard rules (design sections 16 and 23.8): Edit, Write and NotebookEdit. Node 22+, no dependencies.
// It judges only what the edit introduces: a violation already in the file never blocks an unrelated edit.
import { readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve, isAbsolute } from "node:path";
import { findProfile, naturalMapper, noticeOnce } from "./lib/lookup.mjs";
import { loadProfile, openWorkspace, parseRef, validateRules, refCovers, pathKey, profileErrorReason, workspaceRootOf } from "./lib/profile.mjs";
import { SECRET_PATTERNS, isSecretPath, pathForms, realPathOf, INLINE_SECRET_REGEXES, secretOptions } from "./lib/secrets.mjs";
import { toPosix } from "./lib/glob.mjs";
import { SOURCE_EXTENSIONS, isSourceFile } from "./lib/files.mjs";
import { createResolver, parseImportsText } from "./lib/imports.mjs";

if (process.env.WEBRIG_TEST_THROW === "1") throw new Error("WEBRIG_TEST_THROW");

const nonEmpty = (v) => typeof v === "string" && v !== "";
const asList = (v) => (Array.isArray(v) ? v.filter(nonEmpty) : nonEmpty(v) ? [v] : []);
const keyOf = pathKey;

const secretFileText = (name) =>
  `This edit writes to ${name}, which is a secret file. Keep the value out of the repository and list the variable name in .env.example.`;
const secretText = (id) => `This edit writes a secret (${id}). Read it from configuration instead.`;
const withSource = (inv) => (nonEmpty(inv.source) ? `${inv.id} (${inv.source})` : `${inv.id}`);
// A path that keeps a trailing dot ends the sentence itself, so no second period follows it.
const endAt = (where) => (where.endsWith(".") ? where : `${where}.`);
const forbiddenText = (f, where) =>
  `This edit adds text that forbidden rule ${f.id} bans in ${endAt(where)} Remove it or change the rule.`;
const patternBanText = (inv, where) =>
  `This edit adds text that invariant ${withSource(inv)} bans in ${endAt(where)} Remove it or change the invariant.`;
const importBanText = (inv) => {
  const allowed = asList(inv.allowedIn);
  return allowed.length
    ? `This edit adds an import of ${inv.module}, which invariant ${withSource(inv)} allows only in ${allowed.join(", ")}. Move the code there or change the invariant.`
    : `This edit adds an import of ${inv.module}, which invariant ${withSource(inv)} does not allow anywhere. Remove the import or change the invariant.`;
};
const profileText = (path, reason) =>
  `The WEBRIG profile ${path} cannot be applied (${reason}), so only the secret rules apply to edits; fix it or run /webrig:scan.`;
const ruleText = (path, problem) =>
  `The WEBRIG profile ${path} has a rule the write guard cannot apply (${problem}), so that rule is skipped; fix it or run /webrig:scan.`;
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

/** True when the target (repo, repo-relative path) is covered by one of the scope entries. */
function inScope(entries, repo, rel, { tiers }) {
  for (const entry of asList(entries)) {
    let ref = null;
    try { ref = parseRef(entry); } catch { ref = null; }
    if (ref) {
      if (ref.repoId === repo.id && refCovers(ref.glob, rel)) return true;
    } else if (tiers && repo.tiers.includes(entry)) {
      const sub = repo.tierPaths[entry];
      if (!nonEmpty(sub) || refCovers(sub, rel)) return true;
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

/**
 * The first forbidden or direct invariant the edit breaks, as a block decision, or null. Entries
 * in `skip` ("forbidden[0]", "invariants[2]") cannot be applied and are passed over.
 */
function profileDecision(ws, target, before, after, skip) {
  const owner = repoOf(ws, target);
  if (!owner) return null;
  const { repo, rel } = owner;
  const where = `${repo.id}:${rel}`;

  const forbidden = Array.isArray(ws.profile.forbidden) ? ws.profile.forbidden : [];
  for (let i = 0; i < forbidden.length; i++) {
    const f = forbidden[i];
    if (!f || typeof f !== "object" || skip.has(`forbidden[${i}]`)) continue;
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

  const invariants = Array.isArray(ws.profile.invariants) ? ws.profile.invariants : [];
  for (let i = 0; i < invariants.length; i++) {
    const inv = invariants[i];
    if (!inv || typeof inv !== "object" || skip.has(`invariants[${i}]`)) continue;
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

/** Why the profile's repos or workspace root cannot be applied by this guard, or null when they can. */
function shapeProblem(profile) {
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
  return null;
}

// The keys this guard needs, per kind of entry it enforces. Other kinds are not its concern.
const ENFORCED_KEYS = {
  forbidden: ["pattern", "in"],
  "pattern-ban": ["pattern", "in"],
  "import-ban": ["module", "allowedIn"],
  "call-ban": ["client", "bannedIn"],
};

/**
 * Entries the guard enforces but cannot apply, as Map "forbidden[0]" -> first problem (design
 * section 9.1: a profile problem never blocks; the rule is skipped and the scanner reports it).
 */
function unusableRules(profile) {
  const out = new Map();
  let blocking = [];
  try { ({ blocking } = validateRules(profile)); } catch { return out; }
  for (const problem of blocking) {
    const m = /^((invariants|forbidden)\[(\d+)\])\.(\w+)/.exec(problem);
    if (!m || out.has(m[1])) continue;
    const list = m[2] === "forbidden" ? profile.forbidden : profile.invariants;
    const kind = m[2] === "forbidden" ? "forbidden" : list?.[Number(m[3])]?.kind;
    if ((ENFORCED_KEYS[kind] ?? []).includes(m[4])) out.set(m[1], problem);
  }
  return out;
}

/** The notice for a profile problem, the first time it is seen at this profile version; else undefined. */
function noticeFor(profilePath, text) {
  return noticeOnce(profilePath, "write") ? text : undefined;
}

/** A block that carries the call's notice after its message, so a notice already recorded as shown is not lost. */
const withNotice = (d, notice) => (notice ? { ...d, message: `${d.message}\n\n${notice}` } : d);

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
 * Outside a profiled workspace no rule applies (design section 23.7). Inside one, the shipped
 * secret rules (secret files, secret text) always apply, and an unexpected error in them
 * propagates, so guard.mjs blocks. Profile problems never block (section 9.1): a profile that
 * cannot be read or applied leaves only the secret rules (secrets.files included when only its
 * repos or workspace root are malformed), an entry that cannot be applied is skipped, and either
 * is said once per profile version through `notice`, or after the block message when the same
 * call blocks.
 * @param {{ cwd: string, tool_name: string, tool_input: object }} input
 * @returns {{ block: boolean, message?: string, notice?: string }}
 */
export function decideWrite(input) {
  if (!input || typeof input !== "object" || !nonEmpty(input.cwd)) return inlineDecision(input);
  const ti = input.tool_input && typeof input.tool_input === "object" ? input.tool_input : {};
  const raw = input.tool_name === "NotebookEdit" ? ti.notebook_path : ti.file_path;
  if (!nonEmpty(raw)) return { block: false };
  // The path as given and, on win32, its MSYS-style reading (/c/rest as C:/rest); secret files
  // are judged at both.
  const forms = pathForms(isAbsolute(raw) ? "/" : input.cwd, raw);
  const abs = forms[0];
  // AL is ALRIG's domain: never inspected.
  if (/\.al$/i.test(abs)) return { block: false };

  // Outside a profiled workspace the write guard applies no rule.
  const profilePath = forms.reduce((found, f) => found ?? findProfile(f), null);
  if (!profilePath) return { block: false };

  // Rule 1, shipped defaults.
  if (forms.some((f) => isSecretPath(f))) return { block: true, message: secretFileText(basename(abs)) };

  // Rule 2: secret text the edit adds.
  const before = readBefore(abs);
  const after = afterOf(input.tool_name, ti, before).replace(/\r\n/g, "\n");
  const id = newSecret(before, after);
  if (id) return { block: true, message: secretText(id) };

  // The profile's own rules; a profile that cannot be read or applied leaves only the rules above.
  const { profile, error } = loadProfile(profilePath);
  if (!profile) return { block: false, notice: noticeFor(profilePath, profileText(profilePath, profileErrorReason(error))) };
  // Repos or a workspace root that cannot be applied skip the profile's own rules, not its
  // secrets.files: those globs are matched under the workspace root, never through repos.
  const shape = shapeProblem(profile);
  const shapeNotice = shape ? noticeFor(profilePath, profileText(profilePath, shape)) : undefined;

  // Rule 1 with the profile's secrets.files, at the path and at its natural location. The globs
  // are anchored where the profile sits naturally (the main checkout, from a linked worktree) and,
  // so that a natural location resolved wrongly never fails open, where it was read.
  const runtimeRoot = workspaceRootOf(profilePath, profile);
  const opts = secretOptions(profile, runtimeRoot) &&
    secretOptions(profile, workspaceRootOf(naturalMapper(profilePath)(profilePath), profile), runtimeRoot);
  if (opts && forms.some((f) => isSecretPath(f, opts) || isSecretPath(naturalMapper(f)(f), opts))) {
    return withNotice({ block: true, message: secretFileText(basename(abs)) }, shapeNotice);
  }
  if (shape) return { block: false, notice: shapeNotice };

  // Rules 3 to 6: forbidden patterns and direct invariants, skipping entries that cannot be applied.
  const skip = unusableRules(profile);
  const notice = skip.size ? noticeFor(profilePath, ruleText(profilePath, skip.values().next().value)) : undefined;
  const allow = { block: false, notice };
  if (after === before) return allow;
  const has = (v) => Array.isArray(v) && v.length > 0;
  if (!has(profile.forbidden) && !has(profile.invariants)) return allow;
  try {
    const ws = openWorkspace(profilePath, profile);
    const d = profileDecision(ws, realPathOf(abs), before, after, skip);
    return d ? withNotice(d, notice) : allow;
  } catch {
    return { block: false, notice: noticeFor(profilePath, profileText(profilePath, "an entry has an unexpected value")) };
  }
}
