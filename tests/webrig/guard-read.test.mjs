import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync, symlinkSync } from "node:fs";
import { tempDir, writeTree, initRepo, commitAll, runNode, PLUGIN } from "./helpers.mjs";
import { decideRead } from "../../plugins/webrig/scripts/guard-read.mjs";

const GUARD = join(PLUGIN, "scripts", "guard.mjs");
// Secret-shaped names and values are built by concatenation; no test file holds a literal secret.
const ENV = "." + "env";
const ENV_EXAMPLE = ENV + ".example";

function guard(cwd, tool_name, tool_input, env = {}) {
  const input = JSON.stringify({ cwd, tool_name, tool_input, hook_event_name: "PreToolUse" });
  return runNode(GUARD, ["read"], { cwd, input, env: { CLAUDE_PLUGIN_DATA: join(cwd, "..", "cache"), ...env } });
}

function repo(t, files = {}, extra = {}) {
  const ws = tempDir("wr-gr-", t);
  const root = join(ws, "app");
  initRepo(root, { "src/a.ts": "export const a = 1;\n", ...files });
  writeTree(root, extra);
  return { ws, root };
}

test("Read of .env is blocked and names the file; .env.example is allowed", (t) => {
  const { root } = repo(t, { [ENV_EXAMPLE]: "A=\n" }, { [ENV]: "A=" + "1\n" });
  const r = guard(root, "Read", { file_path: join(root, ENV) });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\.env/);
  assert.match(r.stderr, /secret file/);
  assert.equal(guard(root, "Read", { file_path: join(root, ENV_EXAMPLE) }).code, 0);
  assert.equal(guard(root, "Read", { file_path: join(root, "src", "a.ts") }).code, 0);
});

test("Grep with path .env is blocked in every output mode", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  for (const output_mode of ["content", "count", "files_with_matches"]) {
    const r = guard(root, "Grep", { pattern: "A", path: ENV, output_mode });
    assert.equal(r.code, 2, `${output_mode}: ${r.stderr}`);
  }
});

test("repo-wide Grep skips a git-ignored .env, blocks a tracked one, and honours glob", (t) => {
  const ignored = repo(t, { ".gitignore": ENV + "\n" }, { [ENV]: "A=" + "1\n" });
  assert.equal(guard(ignored.root, "Grep", { pattern: "A" }).code, 0);

  const tracked = repo(t, { [ENV]: "A=" + "1\n" });
  const r = guard(tracked.root, "Grep", { pattern: "A", output_mode: "files_with_matches" });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /This search would include \.env, which is a secret file\. Narrow path or glob/);
  assert.equal(guard(tracked.root, "Grep", { pattern: "A", glob: "*.ts" }).code, 0);
  assert.equal(guard(tracked.root, "Grep", { pattern: "A", path: "src" }).code, 0);
});

test("Grep includes hidden and untracked files and a nested secret", (t) => {
  const { root } = repo(t, {}, { ["cfg/.hidden/" + "local.settings.json"]: "{}" });
  const r = guard(root, "Grep", { pattern: "A", path: "cfg" });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /cfg\/\.hidden\/local\.settings\.json/);
});

test("Grep whose glob names a secret file is blocked", (t) => {
  const { root } = repo(t, { ".gitignore": ENV + "\n" }, { [ENV]: "A=" + "1\n" });
  assert.equal(guard(root, "Grep", { pattern: "A", glob: ENV + "*" }).code, 2);
});

test("Grep outside a git repo walks the directory", (t) => {
  const ws = tempDir("wr-gr-", t);
  const dir = join(ws, "plain");
  writeTree(dir, { "a.ts": "x", "sub/x.pem": "y" });
  assert.equal(guard(dir, "Grep", { pattern: "x" }).code, 2);
  assert.equal(guard(dir, "Grep", { pattern: "x", glob: "*.ts" }).code, 0);
});

test("Bash commands that name .env are blocked whatever the verb", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  for (const command of ["cat " + ENV, "cp " + ENV + " x.txt", "git show HEAD:" + ENV, "tar czf a.tgz " + ENV,
    "echo hi && cat '" + ENV + "'", "grep A < " + ENV, "ls -la; cat " + ENV, "cat src/a.ts&cat " + ENV]) {
    const r = guard(root, "Bash", { command });
    assert.equal(r.code, 2, `${command}: ${r.stderr}`);
  }
  for (const command of ["git check-ignore " + ENV, "ls -la", "ls -la " + ENV, "git rm --cached " + ENV, "cat src/a.ts"]) {
    const r = guard(root, "Bash", { command });
    assert.equal(r.code, 0, `${command}: ${r.stderr}`);
  }
});

test("an allowlisted command with a command substitution is still blocked", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  assert.equal(guard(root, "Bash", { command: "ls $(cat " + ENV + ")" }).code, 2);
});

test("PowerShell Copy-Item .env is blocked; Get-Content of a source file is allowed", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  assert.equal(guard(root, "PowerShell", { command: "Copy-Item " + ENV + " x.txt" }).code, 2);
  assert.equal(guard(root, "PowerShell", { command: "Get-Content src\\a.ts" }).code, 0);
  assert.equal(guard(root, "PowerShell", { command: "Test-Path " + ENV }).code, 0);
});

test("with no profile anywhere the shipped defaults still block Read .env", (t) => {
  const ws = tempDir("wr-gr-", t);
  const dir = join(ws, "loose");
  writeTree(dir, { [ENV]: "A=" + "1\n" });
  assert.equal(guard(dir, "Read", { file_path: join(dir, ENV) }).code, 2);
});

test("a workspace profile's secrets.files blocks a file in the workspace", (t) => {
  const ws = tempDir("wr-gr-", t);
  const api = join(ws, "api");
  initRepo(api, { ".claude/webrig.json": JSON.stringify({ schemaVersion: 1, workspaceRoot: "..",
    repos: [{ id: "api", path: "." }], secrets: { files: ["deploy/*.PublishSettings", "deploy/*.creds.txt"] } }) });
  writeTree(ws, { "deploy/x.PublishSettings": "<x/>", "deploy/x.creds.txt": "y", "deploy/notes.txt": "z" });
  assert.equal(guard(api, "Read", { file_path: join(ws, "deploy", "x.PublishSettings") }).code, 2);
  assert.equal(guard(api, "Read", { file_path: join(ws, "deploy", "x.creds.txt") }).code, 2);
  assert.equal(guard(api, "Read", { file_path: join(ws, "deploy", "notes.txt") }).code, 0);
  assert.equal(guard(api, "Bash", { command: "cat ../deploy/x.creds.txt" }).code, 2);
});

test("a sibling repo target finds the profile", (t) => {
  const ws = tempDir("wr-gr-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": JSON.stringify({ schemaVersion: 1,
    repos: [{ id: "api", path: "." }, { id: "web", path: "../web" }], secrets: { files: ["web/config/*.secret.json"] }, workspaceRoot: ".." }) });
  const web = join(ws, "web");
  initRepo(web, { "src/a.ts": "x", "config/app.secret.json": "{}" });
  assert.equal(guard(web, "Read", { file_path: join(web, "config", "app.secret.json") }).code, 2);
  assert.equal(guard(web, "Grep", { pattern: "x", path: "config" }).code, 2);
  assert.equal(guard(web, "Read", { file_path: join(web, "src", "a.ts") }).code, 0);
});

test("secrets.files applies in a git worktree of a profiled sibling, at the sibling's natural location", (t) => {
  const ws = tempDir("wr-gr-", t);
  initRepo(join(ws, "api"), { ".claude/webrig.json": JSON.stringify({ schemaVersion: 1,
    repos: [{ id: "api", path: "." }, { id: "web", path: "../web" }], secrets: { files: ["web/config/*.secret.json"] }, workspaceRoot: ".." }) });
  const web = join(ws, "web");
  initRepo(web, { "src/a.ts": "x", "config/app.secret.json": "{}" });
  const tree = join(tempDir("wr-gr-tree-", t), "web-wt");
  execFileSync("git", ["worktree", "add", "-q", "--detach", tree, "main"], { cwd: web, stdio: "ignore" });
  t.after(() => { try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: web, stdio: "ignore" }); } catch { /* temp */ } });
  assert.equal(guard(tree, "Read", { file_path: join(tree, "config", "app.secret.json") }).code, 2);
  assert.equal(guard(tree, "Grep", { pattern: "x", path: "config" }).code, 2);
  assert.equal(guard(tree, "Bash", { command: "cat config/app.secret.json" }).code, 2);
  assert.equal(guard(tree, "Read", { file_path: join(tree, "src", "a.ts") }).code, 0);
});

test("secrets.files applies in a worktree of the profile's own repo outside the workspace folder", (t) => {
  const ws = tempDir("wr-gr-", t);
  const root = join(ws, "app");
  initRepo(root, { "src/a.ts": "x", "config/prod.json": "{}", ".claude/webrig.json": JSON.stringify({ schemaVersion: 1,
    repos: [{ id: "app", path: "." }], secrets: { files: ["app/config/prod.json"] }, workspaceRoot: ".." }) });
  // workspaceRoot ".." read from the worktree's own profile copy would point at neither location.
  const trees = [join(root, ".claude", "worktrees", "w1"), join(tempDir("wr-gr-far-", t), "deep", "w2")];
  for (const tree of trees) {
    execFileSync("git", ["worktree", "add", "-q", "--detach", tree, "main"], { cwd: root, stdio: "ignore" });
    t.after(() => { try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: root, stdio: "ignore" }); } catch { /* temp */ } });
  }
  for (const tree of trees) {
    assert.equal(guard(tree, "Read", { file_path: join(tree, "config", "prod.json") }).code, 2, `Read in ${tree}`);
    assert.equal(guard(tree, "Grep", { pattern: "x", path: "config" }).code, 2, `Grep in ${tree}`);
    assert.equal(guard(tree, "Grep", { pattern: "x" }).code, 2, `Grep of the tree ${tree}`);
    assert.equal(guard(tree, "Bash", { command: "cat config/prod.json" }).code, 2, `Bash in ${tree}`);
    assert.equal(guard(tree, "Read", { file_path: join(tree, "src", "a.ts") }).code, 0, `Read of a.ts in ${tree}`);
  }
});

test("a shell command naming a secret file inside a worktree is blocked from the main checkout", (t) => {
  const ws = tempDir("wr-gr-", t);
  const root = join(ws, "app");
  initRepo(root, { "src/a.ts": "x", "config/prod.json": "{}", ".claude/webrig.json": JSON.stringify({ schemaVersion: 1,
    repos: [{ id: "app", path: "." }], secrets: { files: ["app/config/prod.json"] }, workspaceRoot: ".." }) });
  const trees = [join(root, ".claude", "worktrees", "w1"), join(ws, "app-wt")];
  for (const tree of trees) {
    execFileSync("git", ["worktree", "add", "-q", "--detach", tree, "main"], { cwd: root, stdio: "ignore" });
    t.after(() => { try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: root, stdio: "ignore" }); } catch { /* temp */ } });
  }
  for (const rel of [".claude/worktrees/w1", "../app-wt"]) {
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/config/prod.json` }).code, 2, `cat of ${rel}`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/config/prod.json` }).code, 2, `Get-Content of ${rel}`);
    assert.equal(guard(root, "Read", { file_path: join(root, ...rel.split("/"), "config", "prod.json") }).code, 2, `Read of ${rel}`);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/src/a.ts` }).code, 0, `cat of a.ts in ${rel}`);
  }
});

/**
 * A profiled repo app (secrets.files app/config/prod.json, plus `secrets`) with worktrees
 * .claude/worktrees/w1 and ../app-wt; `files` are committed too.
 */
function worktreeLayout(t, { secrets = [], files = {} } = {}) {
  const ws = tempDir("wr-gr-", t);
  const root = join(ws, "app");
  initRepo(root, { "src/a.ts": "x", "config/prod.json": "{}", ...files, ".claude/webrig.json": JSON.stringify({ schemaVersion: 1,
    repos: [{ id: "app", path: "." }], secrets: { files: ["app/config/prod.json", ...secrets] }, workspaceRoot: ".." }) });
  const trees = [join(root, ".claude", "worktrees", "w1"), join(ws, "app-wt")];
  for (const tree of trees) {
    execFileSync("git", ["worktree", "add", "-q", "--detach", tree, "main"], { cwd: root, stdio: "ignore" });
    t.after(() => { try { execFileSync("git", ["worktree", "remove", "--force", tree], { cwd: root, stdio: "ignore" }); } catch { /* temp */ } });
  }
  return { ws, root, trees, rels: [".claude/worktrees/w1", "../app-wt"] };
}

test("a shell command naming a worktree's secret file through a symlink of another name is blocked", (t) => {
  const { root, trees, rels } = worktreeLayout(t);
  for (const dir of [root, ...trees]) {
    const why = trySymlink(join("..", "config", "prod.json"), join(dir, "src", "cfg"));
    if (why) return t.skip(why);
  }
  for (const rel of rels) {
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/src/cfg` }).code, 2, `cat of ${rel}/src/cfg`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/src/cfg` }).code, 2, `Get-Content of ${rel}/src/cfg`);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/src/a.ts` }).code, 0, `cat of ${rel}/src/a.ts`);
  }
});

test("a shell command naming a worktree's secret file by its 8.3 short name is blocked", (t) => {
  if (process.platform !== "win32") return t.skip("8.3 short names exist on win32 only");
  const { root, trees, rels } = worktreeLayout(t);
  const short = "PROD~1.JSO";
  for (const dir of [root, ...trees]) {
    if (!existsSync(join(dir, "config", short))) return t.skip("8.3 short names are not created on the temp volume");
  }
  for (const rel of rels) {
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/config/${short}` }).code, 2, `cat of ${rel}/config/${short}`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/config/${short}` }).code, 2, `Get-Content of ${rel}/config/${short}`);
  }
});

test("on win32 a shell command naming a worktree's secret file by its 8.3 short name with a trailing dot is blocked", (t) => {
  if (process.platform !== "win32") return t.skip("8.3 short names and dropped trailing dots exist on win32 only");
  const { root, trees, rels } = worktreeLayout(t);
  const short = "PROD~1.JSO";
  for (const dir of [root, ...trees]) {
    if (!existsSync(join(dir, "config", short))) return t.skip("8.3 short names are not created on the temp volume");
  }
  for (const rel of rels) {
    const win = rel.replace(/\//g, "\\");
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/config/${short}.` }).code, 2, `Get-Content of ${rel}/config/${short}.`);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/config/${short}.` }).code, 2, `cat of ${rel}/config/${short}.`);
    assert.equal(guard(root, "PowerShell", { command: `cmd /c type ${win}\\config.\\${short}` }).code, 2, `cmd type of ${win}\\config.\\${short}`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/src/a.ts.` }).code, 0, `Get-Content of ${rel}/src/a.ts.`);
  }
});

test("on win32 a shell command naming a worktree's secret file through a symlink of another name with a trailing dot is blocked", (t) => {
  if (process.platform !== "win32") return t.skip("Windows drops trailing dots; POSIX does not");
  const { root, trees, rels } = worktreeLayout(t);
  for (const dir of [root, ...trees]) {
    const why = trySymlink(join("..", "config", "prod.json"), join(dir, "src", "cfg"));
    if (why) return t.skip(why);
  }
  for (const rel of rels) {
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/src/cfg.` }).code, 2, `Get-Content of ${rel}/src/cfg.`);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/src/cfg.` }).code, 2, `cat of ${rel}/src/cfg.`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/src/a.ts.` }).code, 0, `Get-Content of ${rel}/src/a.ts.`);
  }
});

test("Read and a shell command of a symlink that exists only in a worktree and opens a secrets.files file are blocked", (t) => {
  const { root, trees, rels } = worktreeLayout(t);
  for (const tree of trees) {
    const why = trySymlink(join("..", "config", "prod.json"), join(tree, "src", "only"));
    if (why) return t.skip(why);
  }
  for (const rel of rels) {
    const at = (...p) => join(root, ...rel.split("/"), ...p);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/src/only` }).code, 2, `cat of ${rel}/src/only`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/src/only` }).code, 2, `Get-Content of ${rel}/src/only`);
    assert.equal(guard(root, "Read", { file_path: at("src", "only") }).code, 2, `Read of ${rel}/src/only`);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/src/a.ts` }).code, 0, `cat of ${rel}/src/a.ts`);
    assert.equal(guard(root, "Read", { file_path: at("src", "a.ts") }).code, 0, `Read of ${rel}/src/a.ts`);
  }
});

test("Read and a shell command of a worktree-only secrets.files file by its 8.3 short name are blocked", (t) => {
  if (process.platform !== "win32") return t.skip("8.3 short names exist on win32 only");
  const { root, trees, rels } = worktreeLayout(t, { secrets: ["app/config/dev.json"], files: { ".gitignore": "config/dev.json\n" } });
  for (const tree of trees) writeTree(tree, { "config/dev.json": "{}" });
  const short = "DEV~1.JSO";
  for (const tree of trees) {
    if (!existsSync(join(tree, "config", short))) return t.skip("8.3 short names are not created on the temp volume");
  }
  for (const rel of rels) {
    const at = (...p) => join(root, ...rel.split("/"), ...p);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/config/dev.json` }).code, 2, `cat of ${rel}/config/dev.json`);
    assert.equal(guard(root, "Bash", { command: `cat ${rel}/config/${short}` }).code, 2, `cat of ${rel}/config/${short}`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content ${rel}/config/${short}` }).code, 2, `Get-Content of ${rel}/config/${short}`);
    assert.equal(guard(root, "Read", { file_path: at("config", short) }).code, 2, `Read of ${rel}/config/${short}`);
    assert.equal(guard(root, "Read", { file_path: at("src", "a.ts") }).code, 0, `Read of ${rel}/src/a.ts`);
  }
});

test("a secret-file block message names a trailing-dot target and ends with one period", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  const r = guard(root, "Grep", { pattern: "A", path: ENV + "." });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\.env\./);
  assert.doesNotMatch(r.stderr, /\.\.(\s|$)/);
});

test("on win32 a path with trailing dots or spaces is judged as the file Windows opens", (t) => {
  if (process.platform !== "win32") return t.skip("Windows drops trailing dots and spaces; POSIX does not");
  const APPSETTINGS = "appsettings" + ".Production.json";
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n", [APPSETTINGS]: "{}", "config/prod.json": "{}" });
  writeTree(root, { ".claude/webrig.json": JSON.stringify({ schemaVersion: 1, repos: [{ id: "app", path: "." }],
    secrets: { files: ["app/config/prod.json"] }, workspaceRoot: ".." }) });
  for (const rel of [ENV + ".", "config/prod.json.", "config/prod.json. .", APPSETTINGS + ".", APPSETTINGS + " "]) {
    assert.equal(guard(root, "Read", { file_path: join(root, ...rel.split("/")) }).code, 2, `Read of "${rel}"`);
    assert.equal(guard(root, "Bash", { command: `cat "${rel}"` }).code, 2, `cat of "${rel}"`);
    assert.equal(guard(root, "PowerShell", { command: `Get-Content "${rel}"` }).code, 2, `Get-Content of "${rel}"`);
  }
  assert.equal(guard(root, "Grep", { pattern: "x", path: "config/prod.json." }).code, 2, "Grep of config/prod.json.");
  assert.equal(guard(root, "Read", { file_path: join(root, "src", "a.ts.") }).code, 0, "Read of a.ts.");
});

test("on win32 a Grep of a directory named with a trailing dot is judged as the directory Windows opens", (t) => {
  if (process.platform !== "win32") return t.skip("Windows drops trailing dots; POSIX does not, so cfg. is another directory there");
  const { root } = repo(t, {}, { ["cfg/" + "local.settings.json"]: "{}", "notes/a.txt": "x" });
  const r = guard(root, "Grep", { pattern: "A", path: "cfg." });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /This search would include cfg\/local\.settings\.json, which is a secret file\./);
  assert.equal(guard(root, "Grep", { pattern: "A", path: "notes." }).code, 0);
});

test("a profile notice is shown with the block when the same call blocks, and not again", (t) => {
  const { root } = repo(t, { ".claude/webrig.json": "{ \"schemaVersion\": 1, " }, { [ENV]: "A=" + "1\n" });
  const r = guard(root, "Grep", { pattern: "A" });
  assert.equal(r.code, 2, r.stderr);
  const [block, notice, ...rest] = r.stderr.replace(/\n$/, "").split("\n\n");
  assert.equal(block, "This search would include .env, which is a secret file. Narrow path or glob to exclude it.");
  assert.match(notice, /^The WEBRIG profile .*webrig\.json cannot be read \(.+\), so only the shipped secret-file names are blocked; fix it or run \/webrig:scan\.$/);
  assert.deepEqual(rest, []);
  assert.doesNotMatch(r.stderr, /A=1/);
  const again = guard(root, "Read", { file_path: join(root, "src", "a.ts") });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.stdout, "");
});

test("on win32 an MSYS-style absolute path to a secrets.files file is blocked", (t) => {
  if (process.platform !== "win32") return t.skip("MSYS drive paths exist on win32 only");
  const { root } = worktreeLayout(t);
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(join(root, "config", "prod.json"));
  assert.ok(m, "the temp directory is on a drive");
  const msys = `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
  assert.equal(guard(root, "Bash", { command: `cat ${msys}` }).code, 2, `cat of ${msys}`);
  assert.equal(guard(root, "Read", { file_path: msys }).code, 2, `Read of ${msys}`);
  assert.equal(guard(root, "Bash", { command: `cat ${msys.replace(/prod\.json$/, "other.json")}` }).code, 0, "cat of other.json");
});

test("fail-safe: a guard module that throws on load still blocks .env and allows a.ts", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  const env = { WEBRIG_TEST_THROW: "1" };
  const r = guard(root, "Read", { file_path: join(root, ENV) }, env);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\.env/);
  assert.equal(guard(root, "Read", { file_path: join(root, "src", "a.ts") }, env).code, 0);
  assert.equal(guard(root, "Bash", { command: "cp " + ENV + " x" }, env).code, 2);
});

test("fail-safe: unreadable stdin allows a non-secret call and does not crash", (t) => {
  const { root } = repo(t);
  const r = runNode(GUARD, ["read"], { cwd: root, input: "{ not json" });
  assert.equal(r.code, 0, r.stderr);
});

test("a profile with a JSON syntax error keeps secret-file blocking", (t) => {
  const { root } = repo(t, { ".claude/webrig.json": "{ \"schemaVersion\": 1, " }, { [ENV]: "A=" + "1\n" });
  assert.equal(guard(root, "Read", { file_path: join(root, ENV) }).code, 2);
  const first = guard(root, "Read", { file_path: join(root, "src", "a.ts") });
  assert.equal(first.code, 0);
  assert.match(JSON.parse(first.stdout).systemMessage,
    /^The WEBRIG profile .*webrig\.json cannot be read \(not valid JSON.*\), so only the shipped secret-file names are blocked; fix it or run \/webrig:scan\.$/);
  const again = guard(root, "Read", { file_path: join(root, "src", "a.ts") });
  assert.equal(again.code, 0);
  assert.equal(again.stdout, "");
});

test("decideRead never throws on malformed input", () => {
  assert.equal(decideRead({ cwd: 5, tool_name: "Read", tool_input: { file_path: ENV } }).block, true);
  assert.equal(decideRead({ cwd: 5, tool_name: "Read", tool_input: { file_path: "a.ts" } }).block, false);
  assert.equal(decideRead(null).block, false);
  assert.equal(decideRead({ cwd: process.cwd(), tool_name: "Bash", tool_input: { command: 42 } }).block, false);
});

test("a negated Grep glob still covers a tracked secret file", (t) => {
  const { root } = repo(t, { [ENV]: "A=" + "1\n" });
  const r = guard(root, "Grep", { pattern: "A", glob: "!*.ts" });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /\.env, which is a secret file\./);
  assert.equal(guard(root, "Grep", { pattern: "A", glob: "!" + ENV }).code, 0);
});

test("repo-wide Grep descends into an untracked nested repo", (t) => {
  const { root } = repo(t);
  initRepo(join(root, "nested"), { [ENV]: "A=" + "1\n", "b.ts": "x" });
  const r = guard(root, "Grep", { pattern: "A" });
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /nested\/\.env/);
  assert.equal(guard(root, "Grep", { pattern: "A", path: "nested" }).code, 2);
  assert.equal(guard(root, "Grep", { pattern: "A", path: "src" }).code, 0);
});

test("repo-wide Grep descends into a nested repo recorded as a gitlink", (t) => {
  const { root } = repo(t);
  initRepo(join(root, "sub"), { [ENV]: "A=" + "1\n" });
  commitAll(root, "add gitlink");
  assert.equal(guard(root, "Grep", { pattern: "A" }).code, 2);
});

test("an allowlisted command chained into a read or fed from a file is blocked", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  for (const command of ["ls " + ENV + " | xargs cat", "git check-ignore " + ENV + " | xargs cat",
    "git check-ignore --stdin -n -v < " + ENV, "git check-ignore --stdin -n -v " + ENV]) {
    const r = guard(root, "Bash", { command });
    assert.equal(r.code, 2, `${command}: ${r.stderr}`);
  }
  for (const command of ["ls " + ENV + " | gc", "ls (gc " + ENV + ")"]) {
    const r = guard(root, "PowerShell", { command });
    assert.equal(r.code, 2, `${command}: ${r.stderr}`);
  }
});

test("escape characters inside a name do not hide it, and the message names the clean file", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  assert.equal(guard(root, "PowerShell", { command: "cat .e" + "`" + "nv" }).code, 2);
  assert.equal(guard(root, "Bash", { command: "cat .e" + "\\" + "nv" }).code, 2);
  const r = guard(root, "PowerShell", { command: "ls (gc " + ENV + ")" });
  assert.match(r.stderr, /Reading \.env is blocked/);
});

test("fail-safe: unparseable stdin naming .env blocks; empty stdin and a missing tool_input allow", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  const bad = runNode(GUARD, ["read"], { cwd: root, input: '{"tool_name":"Read","tool_input":{"file_path":"' + ENV + '"' });
  assert.equal(bad.code, 2, bad.stderr);
  assert.match(bad.stderr, /Reading \.env is blocked/);
  assert.equal(runNode(GUARD, ["read"], { cwd: root, input: "" }).code, 0);
  const noTi = runNode(GUARD, ["read"], { cwd: root, input: JSON.stringify({ cwd: root, tool_name: "Read" }) });
  assert.equal(noTi.code, 0, noTi.stderr);
  const noCwd = runNode(GUARD, ["read"], { cwd: root, input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: ENV } }) });
  assert.equal(noCwd.code, 2, noCwd.stderr);
});

test("the allowlist exempts only one simple command with plain arguments", (t) => {
  const { root } = repo(t, {}, { [ENV]: "A=" + "1\n" });
  for (const command of ["ls " + ENV + " & cat " + ENV, "git check-ignore " + ENV + " & type " + ENV,
    "ls " + ENV + " ${X}", "ls " + ENV + " > out.txt", "ls " + ENV + "; echo", "ls {" + ENV + "}"]) {
    const r = guard(root, "Bash", { command });
    assert.equal(r.code, 2, `${command}: ${r.stderr}`);
  }
  assert.equal(guard(root, "PowerShell", { command: "ls " + ENV + " & gc " + ENV }).code, 2);
  assert.equal(guard(root, "Bash", { command: "ls -la" }).code, 0);
  assert.equal(guard(root, "Bash", { command: "git check-ignore " + ENV }).code, 0);
  assert.equal(guard(root, "Bash", { command: "cat src/a.ts & cat src/a.ts" }).code, 0);
});

/** Makes a file symlink, or returns why this machine does not allow it (Windows without the privilege). */
function trySymlink(target, path) {
  try { symlinkSync(target, path, "file"); return null; } catch (e) { return `symlinks cannot be created here (${e.code})`; }
}

test("Read and Grep of a symlink are blocked when either its name or its target is a secret file", (t) => {
  const { root } = repo(t, { "notes.txt": "n\n" }, { [ENV]: "A=" + "1\n" });
  const why = trySymlink(join(root, ENV), join(root, "settings.txt")) ?? trySymlink(join(root, "notes.txt"), join(root, ENV + ".local"));
  if (why) return t.skip(why);
  for (const name of ["settings.txt", ENV + ".local"]) {
    assert.equal(guard(root, "Read", { file_path: join(root, name) }).code, 2, `Read ${name}`);
    assert.equal(guard(root, "Grep", { pattern: "A", path: name }).code, 2, `Grep path ${name}`);
    assert.equal(guard(root, "Grep", { pattern: "A", path: join(root, name), output_mode: "count" }).code, 2, `Grep count ${name}`);
  }
  assert.equal(guard(root, "Grep", { pattern: "n", path: "notes.txt" }).code, 0);
});
