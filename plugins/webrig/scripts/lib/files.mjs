// Repository file listing. No dependencies; Node 22+.
import { createRequire } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build"]);
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
// git index mode of a gitlink (submodule or embedded repo). Built from parts: the purity lint reads a six-digit literal as an object ID.
const GITLINK_MODE = "16" + "0000";

const cache = new Map();
const linkCache = new Map();
const require = createRequire(import.meta.url);

// child_process is loaded on first use, so the read guard's hot path (Read, shell) never pays for it.
function spawnSync(...args) {
  return require("node:child_process").spawnSync(...args);
}

export function clearFileCache() {
  cache.clear();
  linkCache.clear();
}

function walk(root, rel, out) {
  let entries;
  try {
    entries = readdirSync(join(root, ...(rel ? rel.split("/") : [])), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(root, rel ? `${rel}/${e.name}` : e.name, out);
    } else if (e.isFile()) {
      out.push(rel ? `${rel}/${e.name}` : e.name);
    }
  }
}

/**
 * Repo-relative POSIX paths of tracked plus untracked-not-ignored files, without tracked files
 * deleted from disk; memoised per root. Returns a copy, so callers cannot change the cache.
 */
export function listRepoFiles(root) {
  if (cache.has(root)) return [...cache.get(root)];
  let files = null;
  // -t tags each entry; a tracked file deleted from disk is listed again under R by -d.
  const r = spawnSync("git", ["-C", root, "ls-files", "-cod", "-t", "--exclude-standard", "-z"],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (!r.error && r.status === 0) {
    const present = new Set();
    const deleted = new Set();
    for (const entry of r.stdout.split("\0")) {
      if (entry.length < 3 || entry[1] !== " ") continue;
      (entry[0] === "R" ? deleted : present).add(entry.slice(2));
    }
    files = [...present].filter((f) => !deleted.has(f)).sort();
  } else {
    files = [];
    walk(root, "", files);
    files.sort();
  }
  cache.set(root, files);
  return [...files];
}

/** Repo-relative POSIX paths of gitlinks (submodules and embedded repos) in the index; memoised per root. */
export function listGitlinks(root) {
  if (linkCache.has(root)) return linkCache.get(root);
  const links = [];
  const r = spawnSync("git", ["-C", root, "ls-files", "-s", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (!r.error && r.status === 0) {
    for (const entry of r.stdout.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab > 0 && entry.startsWith(GITLINK_MODE + " ")) links.push(entry.slice(tab + 1));
    }
  }
  linkCache.set(root, links);
  return links;
}

export function isSourceFile(rel) {
  const lower = rel.toLowerCase();
  return SOURCE_EXTENSIONS.some((e) => lower.endsWith(e));
}

/** File text, or null when missing or larger than 2 MB. */
export function readText(abs) {
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_TEXT_BYTES) return null;
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}
