import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { tempDir, writeTree, initRepo, runNode, PLUGIN } from "./helpers.mjs";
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
  assert.match(r.stderr, /This search would include the secret file \.env\. Narrow path or glob/);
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
  assert.equal(guard(root, "Read", { file_path: join(root, "src", "a.ts") }).code, 0);
});

test("decideRead never throws on malformed input", () => {
  assert.equal(decideRead({ cwd: 5, tool_name: "Read", tool_input: { file_path: ENV } }).block, true);
  assert.equal(decideRead({ cwd: 5, tool_name: "Read", tool_input: { file_path: "a.ts" } }).block, false);
  assert.equal(decideRead(null).block, false);
  assert.equal(decideRead({ cwd: process.cwd(), tool_name: "Bash", tool_input: { command: 42 } }).block, false);
});

test("budget: guard's own work is under 30 ms warm, Node start-up under a third of the timeout", (t) => {
  const { root } = repo(t);
  const env = { WEBRIG_GUARD_TIMING: "1" };
  guard(root, "Read", { file_path: join(root, "src", "a.ts") }, env);
  const r = guard(root, "Read", { file_path: join(root, "src", "a.ts") }, env);
  assert.equal(r.code, 0, r.stderr);
  const m = /guard-ms=([\d.]+)/.exec(r.stderr);
  assert.ok(m, `no timing in: ${r.stderr}`);
  assert.ok(Number(m[1]) < 30, `guard-ms=${m[1]}`);
  const t0 = performance.now();
  const s = spawnSync(process.execPath, ["-e", ""]);
  const startup = performance.now() - t0;
  assert.equal(s.status, 0);
  assert.ok(startup < 3334, `node start-up ${startup} ms`);
});
