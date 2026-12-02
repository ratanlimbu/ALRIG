import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { runSecretScan } from "../../plugins/webrig/scripts/secret-scan.mjs";

const HAS_GITLEAKS = !spawnSync("gitleaks", ["version"], { encoding: "utf8" }).error;

function workspace(t, files) {
  const dir = tempDir("wr-secret-", t);
  initRepo(join(dir, "api"), files);
  const profile = { schemaVersion: 1, workspaceRoot: "..", repos: [{ id: "api", path: "../api", tiers: ["api"] }] };
  return openWorkspace(join(dir, "api", ".claude", "webrig.json"), profile);
}

const KEY = "-----BEGIN " + "PRIVATE KEY-----\n" + ("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7" + "\n").repeat(12) + "-----END " + "PRIVATE KEY-----\n";

test("with PATH empty the scan is UNVERIFIED and says gitleaks is not installed", (t) => {
  const ws = workspace(t, { "a.txt": "x\n" });
  const saved = process.env.PATH;
  const keys = Object.keys(process.env).filter((k) => k.toUpperCase() === "PATH");
  try {
    for (const k of keys) delete process.env[k];
    process.env.PATH = "";
    const res = runSecretScan(ws);
    assert.equal(res.length, 1);
    assert.deepEqual([res[0].id, res[0].status, res[0].reason],
      ["secrets.scan", "UNVERIFIED", "gitleaks is not installed, so the secret scan did not run."]);
  } finally {
    for (const k of Object.keys(process.env)) if (k.toUpperCase() === "PATH") delete process.env[k];
    if (saved !== undefined) process.env[keys[0] ?? "PATH"] = saved;
  }
});

test("a private key gives a FAIL with the rule id and no key text", { skip: !HAS_GITLEAKS && "gitleaks is not installed" }, (t) => {
  const ws = workspace(t, { "src/key.txt": KEY, "src/ok.txt": "hello\n" });
  const res = runSecretScan(ws);
  const fails = res.filter((r) => r.status === "FAIL");
  assert.ok(fails.length >= 1, JSON.stringify(res));
  assert.equal(fails[0].id, "secrets.scan");
  assert.equal(fails[0].repo, "api");
  assert.equal(fails[0].file, "src/key.txt");
  assert.ok(fails[0].line >= 1);
  assert.ok(fails[0].evidence && !/\s/.test(fails[0].evidence));
  const json = JSON.stringify(res);
  assert.ok(!json.includes("PRIVATE KEY"), json);
  assert.ok(!json.includes("MIIEvQIBADAN"), json);
});

// A stub gitleaks (a node script run through the test hook): `version` succeeds, `dir` exits with `code`
// and writes `report` (when given) to --report-path.
function stub(t, code, report) {
  const file = join(tempDir("wr-stub-", t), "stub.mjs");
  writeFileSync(file, [
    "import { writeFileSync } from 'node:fs';",
    "const a = process.argv.slice(2);",
    "if (a[0] === 'version') process.exit(0);",
    `const r = ${JSON.stringify(report ?? null)};`,
    "if (r !== null) writeFileSync(a[a.indexOf('--report-path') + 1], r);",
    `process.exit(${code});`,
  ].join("\n"));
  return [process.execPath, file];
}

const failed = (ws) => `gitleaks failed on repo api, so the secret scan did not run there; run gitleaks dir ${ws.repos[0].root} to see the error.`;

test("exit 1 with no report is UNVERIFIED, never clean", (t) => {
  const ws = workspace(t, { "a.txt": "x\n" });
  const res = runSecretScan(ws, { gitleaks: stub(t, 1) });
  assert.deepEqual(res.map((r) => [r.id, r.status, r.reason]), [["secrets.scan", "UNVERIFIED", failed(ws)]]);
});

test("exit 1 with an unparsable or empty report is UNVERIFIED", (t) => {
  const ws = workspace(t, { "a.txt": "x\n" });
  for (const report of ["{not json", "[]", "{}"]) {
    const res = runSecretScan(ws, { gitleaks: stub(t, 1, report) });
    assert.deepEqual(res.map((r) => r.status), ["UNVERIFIED"], report);
  }
});

test("exit 2 is UNVERIFIED", (t) => {
  const ws = workspace(t, { "a.txt": "x\n" });
  const res = runSecretScan(ws, { gitleaks: stub(t, 2) });
  assert.deepEqual(res.map((r) => [r.status, r.reason]), [["UNVERIFIED", failed(ws)]]);
});

test("exit 0 with no report is clean; a finding with an absolute File is repo-relative", (t) => {
  const ws = workspace(t, { "a.txt": "x\n" });
  assert.deepEqual(runSecretScan(ws, { gitleaks: stub(t, 0) }), []);
  const abs = join(ws.repos[0].root, "src", "k.txt");
  mkdirSync(join(ws.repos[0].root, "src"));
  writeFileSync(abs, "k\n");
  const res = runSecretScan(ws, { gitleaks: stub(t, 1, JSON.stringify([{ File: abs, StartLine: 3 }])) });
  assert.deepEqual(res.map((r) => [r.status, r.file, r.line, r.evidence]), [["FAIL", "src/k.txt", 3, "unknown-rule"]]);
});

test("a gitleaks that is present but fails its version probe is not reported as missing", (t) => {
  const ws = workspace(t, { "a.txt": "x\n" });
  const file = join(tempDir("wr-stub-", t), "bad.mjs");
  writeFileSync(file, "process.exit(3);\n");
  const res = runSecretScan(ws, { gitleaks: [process.execPath, file] });
  assert.equal(res.length, 1);
  assert.match(res[0].reason, /^gitleaks did not run correctly/);
});

const CONN = "Account" + "Key=" + "abcdefgh12345678";

test("a git-ignored file is not reported; a tracked one is", { skip: !HAS_GITLEAKS && "gitleaks is not installed" }, (t) => {
  const env = "." + "env";
  const ws = workspace(t, { ".gitignore": "dist/\nlocal" + env + "\n", [env]: "STORAGE=" + CONN + "\n", "src/ok.txt": "hello\n" });
  writeFileSync(join(ws.repos[0].root, "local" + env), "STORAGE=" + CONN + "\n");
  mkdirSync(join(ws.repos[0].root, "dist"));
  writeFileSync(join(ws.repos[0].root, "dist", "bundle.js"), "const c = \"" + CONN + "\";\n");
  const res = runSecretScan(ws);
  const files = res.filter((r) => r.status === "FAIL").map((r) => r.file);
  assert.ok(files.includes(env), JSON.stringify(res));
  assert.ok(!files.includes("local" + env), JSON.stringify(res));
  assert.ok(!files.includes("dist/bundle.js"), JSON.stringify(res));
});

// A project rule the shipped configuration does not have; the value is built by concatenation.
const PROJECT_TOML = [
  "title = \"Contoso rules\"",
  "[[rules]]",
  "id = \"contoso-token\"",
  "description = \"Contoso service token\"",
  "regex = \"CONTOSO-[0-9A-Z]{8}\"",
  "keywords = [\"contoso-\"]",
  "",
].join("\n");
const CONTOSO = "CONTOSO-" + "7Q4K9X2M";

test("a repository's own .gitleaks.toml is used instead of the shipped one", { skip: !HAS_GITLEAKS && "gitleaks is not installed" }, (t) => {
  const plain = workspace(t, { "src/a.txt": "token " + CONTOSO + "\n" });
  assert.deepEqual(runSecretScan(plain).filter((r) => r.status === "FAIL"), []);
  const own = workspace(t, { ".gitleaks.toml": PROJECT_TOML, "src/a.txt": "token " + CONTOSO + "\n" });
  const res = runSecretScan(own);
  assert.deepEqual(res.filter((r) => r.status === "FAIL").map((r) => [r.file, r.evidence]), [["src/a.txt", "contoso-token"]]);
  assert.ok(!JSON.stringify(res).includes("7Q4K9X2M"));
});

test("a version probe that times out says so in one sentence", (t) => {
  const ws = workspace(t, { "a.txt": "x\n" });
  const file = join(tempDir("wr-stub-", t), "slow.mjs");
  writeFileSync(file, "setTimeout(() => process.exit(0), 5000);\n");
  const res = runSecretScan(ws, { gitleaks: [process.execPath, file], versionTimeoutMs: 300 });
  assert.deepEqual(res.map((r) => [r.status, r.reason]),
    [["UNVERIFIED", "gitleaks did not answer its version check within 0.3 seconds, so the secret scan did not run; check the gitleaks installation."]]);
});
