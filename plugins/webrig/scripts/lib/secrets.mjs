// Secret-file globs, secret text patterns and redaction. Node 22+, no dependencies.
import { realpathSync } from "node:fs";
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
  { id: "bearer-jwt", regex: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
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

function relativeTo(root, path) {
  const p = toPosix(path);
  const r = toPosix(root).replace(/\/+$/, "");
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

/** True when the path, or what it resolves to, is a secret file. Never throws. */
export function isSecretPath(absPath, opts = {}) {
  try {
    const candidates = [String(absPath)];
    try {
      const real = realpathSync.native(String(absPath));
      if (real && real !== candidates[0]) candidates.push(real);
    } catch { /* path does not exist or cannot be resolved */ }
    let workspaceReal = null;
    if (opts.workspaceRoot) {
      try { workspaceReal = realpathSync.native(opts.workspaceRoot); } catch { /* ignore */ }
    }
    return candidates.some((c, i) =>
      isDefaultSecret(c) ||
      isExtraSecret(c, opts.extraGlobs, opts.workspaceRoot) ||
      (i > 0 && workspaceReal && isExtraSecret(c, opts.extraGlobs, workspaceReal)));
  } catch {
    return false;
  }
}

function globalOf(regex) {
  const flags = regex.flags.includes("g") ? regex.flags : regex.flags + "g";
  return new RegExp(regex.source, flags);
}

function matchRanges(text) {
  const out = [];
  for (const { id, regex } of SECRET_PATTERNS) {
    for (const m of text.matchAll(globalOf(regex))) {
      out.push({ id, index: m.index, end: m.index + m[0].length });
    }
  }
  return out.sort((a, b) => a.index - b.index || b.end - a.end);
}

/** @returns {{ id: string, index: number }[]} */
export function findSecrets(text) {
  return matchRanges(String(text)).map(({ id, index }) => ({ id, index }));
}

/** Replace every secret match with [redacted]; overlapping matches merge into one. */
export function redact(text) {
  const s = String(text);
  let out = "";
  let pos = 0;
  let curEnd = -1;
  for (const r of matchRanges(s)) {
    if (r.index < curEnd) { curEnd = Math.max(curEnd, r.end); continue; }
    if (curEnd >= 0) { pos = curEnd; }
    out += s.slice(pos, r.index) + "[redacted]";
    pos = r.index;
    curEnd = r.end;
  }
  return out + s.slice(curEnd >= 0 ? curEnd : 0);
}
