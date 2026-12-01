// Shared test helpers for WEBRIG. No dependencies; Node 22+.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

export const PLUGIN = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "webrig");
export const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");

/** Make a temp directory; pass the test context as `t` to remove it afterwards. */
export function tempDir(prefix = "webrig-", t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  if (t && typeof t.after === "function") {
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  }
  return dir;
}

/** Write files (relative POSIX paths) under root, creating directories. */
export function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(root, ...rel.split("/"));
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

const IDENT = ["-c", "user.name=Test User", "-c", "user.email=test@example.com",
  "-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"];

function git(root, args) {
  return execFileSync("git", [...IDENT, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** git init -b main, write files, commit; returns HEAD sha. */
export function initRepo(root, files = {}, message = "initial") {
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q", "-b", "main"]);
  writeTree(root, files);
  return commitAll(root, message);
}

/** Stage everything and commit (allowing an empty commit); returns HEAD sha. */
export function commitAll(root, message) {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

// Fixture files stored under another name, so they do not change how the host repository behaves.
const STORED_AS = { _gitignore: ".gitignore" };
const REPO_MARKER = ".webrig-repo";

function copyFixture(src, dest, repos) {
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (e.isDirectory()) {
      copyFixture(join(src, e.name), join(dest, e.name), repos);
    } else if (e.name === REPO_MARKER) {
      repos.push(dest);
    } else {
      copyFileSync(join(src, e.name), join(dest, Object.hasOwn(STORED_AS, e.name) ? STORED_AS[e.name] : e.name));
    }
  }
}

/**
 * Copy tests/webrig/fixtures/<name> to a temp directory, restore renamed files, and make each
 * directory that holds a `.webrig-repo` marker a git repo with one commit. The marker is not
 * copied. Returns the copy's root.
 */
export function materialise(name, t) {
  const root = join(tempDir(`wr-${name}-`, t), name);
  const repos = [];
  copyFixture(join(FIXTURES, name), root, repos);
  for (const dir of repos.sort()) initRepo(dir);
  return root;
}

/** Run a node script synchronously. */
export function runNode(script, args = [], opts = {}) {
  const r = spawnSync(process.execPath, [script, ...args], {
    cwd: opts.cwd,
    input: opts.input,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const stderr = (r.stderr ?? "") + (r.error ? `\n${r.error.message}` : "");
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr };
}

/** Median wall time, in ms, of three `node -e ""` start-ups on this machine. */
export function nodeStartupMedianMs() {
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    const s = spawnSync(process.execPath, ["-e", ""]);
    samples.push(performance.now() - t0);
    if (s.status !== 0) throw new Error(`node -e "" exited ${s.status}`);
  }
  return samples.sort((a, b) => a - b)[1];
}

/**
 * The guard's own time budget (design section 23.9): measured against Node start-up on this
 * machine, not a fixed number. 30 ms, or 40% of the start-up median when that is larger.
 */
export function guardBudgetMs(startupMedianMs) {
  return Math.max(30, 0.4 * startupMedianMs);
}
