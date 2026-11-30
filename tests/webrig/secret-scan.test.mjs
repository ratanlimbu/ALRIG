import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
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
    process.env[keys[0] ?? "PATH"] = saved;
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
