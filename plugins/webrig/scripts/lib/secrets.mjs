// Secret-file globs, secret text patterns and redaction. Node 22+, no dependencies.
import { existsSync, realpathSync } from "node:fs";
import { basename as pathBasename, dirname, join, posix, resolve } from "node:path";
import { matchAny, matchGlob, toPosix, defaultCaseInsensitive } from "./glob.mjs";

export const DEFAULT_SECRET_GLOBS = [
  ".env*", "*.PublishSettings", "*.pfx", "*.p12", "*.pem", "*.key",
  "local.settings.json", "appsettings.*.json", ".npmrc",
];
export const SECRET_EXCEPTIONS = [".env.example"];

// The same five basename regexes guard.mjs inlines. Lint check 9 compares the two.
export const INLINE_SECRET_REGEXES = [
  /^\.env(?!\.example$)/i,
  /\.(publishsettings|pfx|p12|pem|key)$/i,
  /^local\.settings\.json$/i,
  /^appsettings\..+\.json$/i,
  /^\.npmrc$/i,
];

export const SECRET_PATTERNS = [
  { id: "entra-client-secret", regex: /[A-Za-z0-9_~.]{3}\dQ~[A-Za-z0-9_~.\-]{31,34}/ },
  { id: "connection-string-key", regex: /(?:AccountKey|SharedAccessKey|Password|Pwd)=[^;'"\s]{8,}/i },
  { id: "bearer-jwt", regex: /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { id: "private-key", regex: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { id: "pem-block", regex: /-----BEGIN [A-Z ]+-----/ },
  { id: "publish-profile-password", regex: /userPWD="[^"]+"/ },
];

function basename(p) {
  const parts = toPosix(p).split("/");
  return parts[parts.length - 1];
}

function isDefaultSecret(path) {
  const base = basename(path);
  if (!base) return false;
  if (SECRET_EXCEPTIONS.some((e) => e.toLowerCase() === base.toLowerCase())) return false;
  return matchAny(DEFAULT_SECRET_GLOBS, base, { caseInsensitive: true });
}

const WIN32 = process.platform === "win32";

/**
 * The path as Windows opens it: on win32, each segment without its trailing dots and spaces
 * (`prod.json.` and `prod.json ` open prod.json). A segment of only dots and spaces is kept.
 * Unchanged on other platforms.
 * @param {string} p @returns {string}
 */
export function windowsPath(p) {
  if (!WIN32 || !/[. ](?=[\\/]|$)/.test(p)) return p;
  return p.split(/([\\/])/).map((s) => (s === "/" || s === "\\" || /^[. ]*$/.test(s) ? s : s.replace(/[. ]+$/, ""))).join("");
}

/**
 * On win32, an MSYS-style absolute path `/c/rest` as `C:/rest` when drive C: exists; otherwise
 * null. Only a single-letter first segment followed by a separator is read as a drive, so a bare
 * switch such as `/c` or `/q` is never one (and never probes a drive). Always null on other platforms.
 * @param {string} p @returns {string|null}
 */
export function msysPath(p) {
  if (!WIN32) return null;
  const m = /^[\\/]([A-Za-z])[\\/](.*)$/s.exec(String(p));
  if (!m) return null;
  const drive = m[1].toUpperCase() + ":/";
  try { if (!existsSync(drive)) return null; } catch { return null; }
  return drive + m[2];
}

/**
 * The absolute paths a guard judges for a path argument: `raw` resolved against `cwd`, and on
 * win32 also its MSYS-style reading (`/c/rest` as `C:/rest`) when that differs. Never throws.
 * @param {string} cwd @param {string} raw @returns {string[]}
 */
export function pathForms(cwd, raw) {
  const abs = resolve(cwd, raw);
  const m = msysPath(raw);
  if (m === null) return [abs];
  const alt = resolve(m);
  return alt === abs ? [abs] : [abs, alt];
}

/** Normalise separators and dot segments, so a path that does not exist yet cannot dodge a glob. */
function normalize(p) {
  const n = posix.normalize(toPosix(p));
  return n.length > 1 ? n.replace(/\/+$/, "") : n;
}

function relativeTo(root, path) {
  const p = normalize(path);
  const r = normalize(root).replace(/\/+$/, "");
  const ci = defaultCaseInsensitive();
  const head = p.slice(0, r.length + 1);
  const want = r + "/";
  if (ci ? head.toLowerCase() === want.toLowerCase() : head === want) return p.slice(r.length + 1);
  return null;
}

function isExtraSecret(path, extraGlobs, workspaceRoot) {
  if (!extraGlobs || !extraGlobs.length || !workspaceRoot) return false;
  const rel = relativeTo(workspaceRoot, path);
  return rel !== null && matchAny(extraGlobs, rel, { caseInsensitive: defaultCaseInsensitive() });
}

/**
 * Real path of p; for a path that does not exist yet, the real path of its nearest existing
 * ancestor plus the rest, so a new file under a symlinked or short-named directory resolves too.
 * Never throws: returns the resolved path when nothing can be resolved.
 */
export function realPathOf(p) {
  try {
    const abs = resolve(String(p));
    if (existsSync(abs)) {
      try { return realpathSync.native(abs); } catch { return abs; }
    }
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(realPathOf(parent), pathBasename(abs));
  } catch {
    return String(p);
  }
}

/**
 * True when the path, or what it resolves to, is a secret file: a shipped default, or one of
 * `opts.extraGlobs` relative to `opts.workspaceRoot` or, when set, `opts.alsoWorkspaceRoot`.
 * On win32 the path is judged as given and as Windows opens it (windowsPath: `prod.json.` opens
 * prod.json); either makes it secret. Never throws; fails closed.
 */
export function isSecretPath(absPath, opts) {
  if (secretPathAsGiven(absPath, opts)) return true;
  let opened = absPath;
  try { opened = windowsPath(String(absPath)); } catch { /* judged as given */ }
  return opened !== absPath && opened !== String(absPath) && secretPathAsGiven(opened, opts);
}

function secretPathAsGiven(absPath, opts) {
  let byDefault = false;
  try { byDefault = isDefaultSecret(String(absPath)); } catch { /* keep false */ }
  if (byDefault) return true;
  try {
    opts = opts ?? {};
    const candidates = [String(absPath)];
    try {
      const real = realPathOf(String(absPath));
      if (real && real !== candidates[0]) candidates.push(real);
    } catch { /* cannot be resolved */ }
    const roots = opts.alsoWorkspaceRoot ? [opts.workspaceRoot, opts.alsoWorkspaceRoot] : [opts.workspaceRoot];
    const anchors = roots.map((root) => {
      let real = null;
      if (root) {
        try { real = realpathSync.native(root); } catch { /* ignore */ }
      }
      return { root, real };
    });
    return candidates.some((c, i) =>
      isDefaultSecret(c) ||
      anchors.some(({ root, real }) =>
        isExtraSecret(c, opts.extraGlobs, root) ||
        (i > 0 && real && isExtraSecret(c, opts.extraGlobs, real))));
  } catch {
    return byDefault;
  }
}

function globalOf(regex) {
  const flags = regex.flags.includes("g") ? regex.flags : regex.flags + "g";
  return new RegExp(regex.source, flags);
}

// A key block is secret through its END line; with no END line, to the end of the input.
function blockEnd(text, matchText, from) {
  const label = /^-----BEGIN ([A-Z ]+)-----/.exec(matchText);
  if (!label) return from;
  const endMark = "-----END " + label[1] + "-----";
  const at = text.indexOf(endMark, from);
  return at < 0 ? text.length : at + endMark.length;
}

function matchRanges(text, extendBlocks = false) {
  const out = [];
  for (const { id, regex } of SECRET_PATTERNS) {
    for (const m of text.matchAll(globalOf(regex))) {
      let end = m.index + m[0].length;
      if (extendBlocks && (id === "private-key" || id === "pem-block")) end = blockEnd(text, m[0], end);
      out.push({ id, index: m.index, end });
    }
  }
  return out.sort((a, b) => a.index - b.index || b.end - a.end);
}

/** @returns {{ id: string, index: number }[]} */
export function findSecrets(text) {
  return matchRanges(String(text)).map(({ id, index }) => ({ id, index }));
}

// The user and password of a `scheme://user:pass@host` URL; scheme and host stay.
const URL_USERINFO = /(?<=\b[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/?#@:]*:[^\s@]+(?=@)/g;

/**
 * Replace every secret match with [redacted]; overlapping matches merge into one. The
 * credentials of a `scheme://user:pass@host` URL are replaced too.
 */
export function redact(text) {
  return redactPatterns(text).replace(URL_USERINFO, "[redacted]");
}

function redactPatterns(text) {
  const s = String(text);
  let out = "";
  let pos = 0;
  let curEnd = -1;
  for (const r of matchRanges(s, true)) {
    if (r.index < curEnd) { curEnd = Math.max(curEnd, r.end); continue; }
    if (curEnd >= 0) { pos = curEnd; }
    out += s.slice(pos, r.index) + "[redacted]";
    pos = r.index;
    curEnd = r.end;
  }
  return out + s.slice(curEnd >= 0 ? curEnd : 0);
}

/**
 * The profile's `secrets.files` globs, matched relative to `workspaceRoot`, as the options
 * isSecretPath takes; null when the profile lists none. The one place every consumer (read guard,
 * write guard, scanner) builds them. `workspaceRoot` is the one the profile names at its natural
 * location (the main checkout, when the profile is read in a linked git worktree); `runtimeRoot`,
 * the one it names where it was read, is matched as well when it differs, so a natural location
 * resolved wrongly never lets through a file that the runtime anchoring stops.
 * @param {object} profile @param {string} workspaceRoot @param {string} [runtimeRoot]
 * @returns {{ extraGlobs: string[], workspaceRoot: string, alsoWorkspaceRoot?: string }|null}
 */
export function secretOptions(profile, workspaceRoot, runtimeRoot) {
  const files = profile && profile.secrets && Array.isArray(profile.secrets.files)
    ? profile.secrets.files.filter((f) => typeof f === "string" && f !== "")
    : [];
  if (!files.length || !workspaceRoot) return null;
  return runtimeRoot && resolve(runtimeRoot) !== resolve(workspaceRoot)
    ? { extraGlobs: files, workspaceRoot, alsoWorkspaceRoot: runtimeRoot }
    : { extraGlobs: files, workspaceRoot };
}

/**
 * True when a repo file is a secret file wherever the repo is checked out: the shipped defaults on
 * the file itself, and the profile's globs on the file itself and on the same file at each of the
 * repo's natural locations (where its profiled path puts it). A match at any place makes it secret.
 * So a `--repo` copy, a `--ref` worktree or a base worktree in the temp directory keeps the
 * profile's secret files out of every scan.
 * @param {string} root where the repo is checked out @param {string} rel repo-relative POSIX path
 * @param {string|null|Array<string|null|undefined>} naturalRoots
 * @param {{ extraGlobs: string[], workspaceRoot: string }|null} opts
 */
export function isSecretRepoFile(root, rel, naturalRoots, opts) {
  const parts = rel.split("/");
  const abs = join(root, ...parts);
  if (isSecretPath(abs)) return true;
  if (!opts || !opts.extraGlobs || !opts.extraGlobs.length) return false;
  if (isSecretPath(abs, opts)) return true;
  const others = (Array.isArray(naturalRoots) ? naturalRoots : [naturalRoots]).filter((r) => typeof r === "string" && r !== "");
  return [...new Set(others)].some((r) => isSecretPath(join(r, ...parts), opts));
}
