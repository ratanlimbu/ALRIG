import { test } from "node:test";
import assert from "node:assert/strict";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SECRET_GLOBS, SECRET_EXCEPTIONS, SECRET_PATTERNS, INLINE_SECRET_REGEXES,
  isSecretPath, findSecrets, redact,
} from "../../plugins/webrig/scripts/lib/secrets.mjs";
import { tempDir, writeTree } from "./helpers.mjs";

test("default secret files are detected, .env.example is not", () => {
  assert.ok(isSecretPath("/r/.env"));
  assert.ok(isSecretPath("/r/.env.local"));
  assert.ok(!isSecretPath("/r/.env.example"));
  assert.ok(!isSecretPath("/r/.ENV.Example"));
  for (const n of ["a.PublishSettings", "a.pfx", "a.P12", "a.pem", "a.key", "local.settings.json", "appsettings.Prod.json", ".npmrc"]) {
    assert.ok(isSecretPath("/r/x/" + n), n);
  }
  assert.ok(!isSecretPath("/r/appsettings.json"));
  assert.ok(!isSecretPath("/r/readme.md"));
  assert.ok(DEFAULT_SECRET_GLOBS.length === 9 && SECRET_EXCEPTIONS[0] === ".env.example");
});

test("Windows-style paths work on any platform", () => {
  assert.ok(isSecretPath("C:\\Repo\\api\\.ENV"));
  assert.ok(isSecretPath("D:\\My Repos\\café\\.env"));
  assert.ok(!isSecretPath("C:\\Repo\\api\\.env.example"));
});

test("symlink to a secret file is detected", (t) => {
  const d = tempDir("webrig-sec-", t);
  writeTree(d, { ".env": "A=1\n" });
  const link = join(d, "link.txt");
  try { symlinkSync(join(d, ".env"), link); }
  catch (e) { if (e.code === "EPERM") return t.skip("symlink not permitted"); throw e; }
  assert.ok(isSecretPath(link));
});

test("extra globs match relative to the workspace root", () => {
  assert.ok(isSecretPath("/ws/deploy/a.json", { extraGlobs: ["deploy/*.json"], workspaceRoot: "/ws" }));
  assert.ok(!isSecretPath("/ws/other/a.json", { extraGlobs: ["deploy/*.json"], workspaceRoot: "/ws" }));
});

test("isSecretPath never throws", () => {
  assert.equal(isSecretPath(""), false);
  assert.equal(isSecretPath("/no/such/dir/x.txt\0bad"), false);
});

test("inline regexes are the five basename regexes", () => {
  assert.deepEqual(INLINE_SECRET_REGEXES.map(String), [
    "/^\\.env(?!\\.example$)/i",
    "/\\.(publishsettings|pfx|p12|pem|key)$/i",
    "/^local\\.settings\\.json$/i",
    "/^appsettings\\..+\\.json$/i",
    "/^\\.npmrc$/i",
  ]);
});

const rep = (s, n) => s.repeat(n);
const SAMPLES = {
  "entra-client-secret": ["abc8" + "Q~" + rep("x", 34), "abc8" + "Q~" + rep("x", 10)],
  "connection-string-key": ["Account" + "Key=" + rep("a", 20), "Account" + "Key=short"],
  "bearer-jwt": ["ey" + "J" + rep("a", 12) + ".ey" + "J" + rep("b", 12) + "." + rep("c", 12), "ey" + "J" + rep("a", 12) + ".abc.def"],
  "private-key": ["-----BEGIN " + "RSA PRIVATE KEY-----", "-----BEGIN " + "PUBLIC KEY-----"],
  "pem-block": ["-----BEGIN " + "CERTIFICATE-----", "BEGIN CERTIFICATE"],
  "publish-profile-password": ['user' + 'PWD="' + rep("p", 8) + '"', 'user' + 'PWD=""'],
};

test("every pattern matches its sample and not its near miss", () => {
  assert.deepEqual(SECRET_PATTERNS.map((p) => p.id).sort(), Object.keys(SAMPLES).sort());
  for (const [id, [hit, miss]] of Object.entries(SAMPLES)) {
    assert.ok(findSecrets("x " + hit + " y").some((f) => f.id === id), id + " hit");
    assert.ok(!findSecrets("x " + miss + " y").some((f) => f.id === id), id + " miss");
  }
});

test("findSecrets is repeatable (no lastIndex leak)", () => {
  const s = "x " + SAMPLES["pem-block"][0];
  assert.equal(findSecrets(s).length, findSecrets(s).length);
  assert.ok(findSecrets(s).length > 0);
});

test("redact replaces each match", () => {
  const key = "Account" + "Key=" + rep("a", 20);
  assert.equal(redact("x " + key + " y"), "x [redacted] y");
  assert.equal(redact("clean text"), "clean text");
});

test("redact leaves no fragment of overlapping matches", () => {
  const hdr = "-----BEGIN " + "RSA PRIVATE KEY-----";
  assert.equal(redact("a " + hdr + " b"), "a [redacted] b");
  const both = "Pass" + "word=" + rep("q", 12) + "ey" + "J" + rep("a", 12) + ".ey" + "J" + rep("b", 12) + "." + rep("c", 12);
  assert.ok(!/q{4}|a{4}|c{4}/.test(redact(both)));
});
