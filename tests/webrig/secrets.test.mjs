import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_SECRET_GLOBS, SECRET_EXCEPTIONS, SECRET_PATTERNS, INLINE_SECRET_REGEXES,
  isSecretPath, findSecrets, redact, secretOptions,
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

test("windowsPath and msysPath normalise on win32 only", async () => {
  const { windowsPath, msysPath, pathForms } = await import("../../plugins/webrig/scripts/lib/secrets.mjs");
  const opts = { extraGlobs: ["app/config/prod.json"], workspaceRoot: "/ws" };
  if (process.platform !== "win32") {
    for (const p of ["/ws/app/config/prod.json.", "/ws/app/config/prod.json ", "/c/ws/a"]) assert.equal(windowsPath(p), p);
    assert.equal(msysPath("/c/ws/a"), null);
    assert.deepEqual(pathForms("/ws", "/c/ws/a"), ["/c/ws/a"]);
    assert.ok(!isSecretPath("/ws/app/config/prod.json.", opts));
    assert.ok(!isSecretPath("/r/appsettings" + ".Production.json."));
    return;
  }
  assert.equal(windowsPath("C:\\ws\\app.\\config \\prod.json. ."), "C:\\ws\\app\\config\\prod.json");
  assert.equal(windowsPath("C:/ws/../a/./b"), "C:/ws/../a/./b");
  assert.ok(isSecretPath("C:\\ws\\app\\config\\prod.json.", { extraGlobs: ["app/config/prod.json"], workspaceRoot: "C:\\ws" }));
  assert.ok(isSecretPath("C:\\r\\appsettings" + ".Production.json "));
  const drive = process.cwd()[0];
  assert.equal(msysPath(`/${drive.toLowerCase()}/ws/a`), `${drive.toUpperCase()}:/ws/a`);
  assert.equal(msysPath(`/${drive.toLowerCase()}/`), `${drive.toUpperCase()}:/`);
  assert.equal(msysPath("/cd/ws"), null);
  assert.equal(msysPath("C:/ws"), null);
  assert.equal(pathForms("C:\\x", `/${drive}/ws/a`).length, 2);
  assert.equal(pathForms("C:\\x", "a/b").length, 1);
});

test("msysPath reads a drive only when a path follows the letter, so a bare switch such as /c is never a drive", async () => {
  const { msysPath, pathForms } = await import("../../plugins/webrig/scripts/lib/secrets.mjs");
  for (const s of ["/c", "/s", "/q", "\\c", `/${process.cwd()[0].toLowerCase()}`]) {
    assert.equal(msysPath(s), null, s);
    assert.equal(pathForms(process.cwd(), s).length, 1, s);
  }
  if (process.platform !== "win32") return;
  const drive = process.cwd()[0];
  assert.equal(msysPath(`/${drive.toLowerCase()}/`), `${drive.toUpperCase()}:/`);
  assert.equal(msysPath(`\\${drive.toLowerCase()}\\ws`), `${drive.toUpperCase()}:/ws`);
});

test("secretOptions anchors at the natural root and also at a differing runtime root", () => {
  const profile = { secrets: { files: ["app/config/prod.json"] } };
  assert.deepEqual(secretOptions(profile, "/ws", "/ws"), { extraGlobs: ["app/config/prod.json"], workspaceRoot: "/ws" });
  assert.deepEqual(secretOptions(profile, "/ws"), { extraGlobs: ["app/config/prod.json"], workspaceRoot: "/ws" });
  const opts = secretOptions(profile, "/ws", "/ws/app/.claude/worktrees");
  assert.equal(opts.alsoWorkspaceRoot, "/ws/app/.claude/worktrees");
  // Either anchoring makes a file secret, so a natural root resolved wrongly never fails open.
  assert.ok(isSecretPath("/ws/app/config/prod.json", opts));
  assert.ok(isSecretPath("/ws/app/.claude/worktrees/app/config/prod.json", opts));
  assert.ok(isSecretPath("/ws/app/config/prod.json", secretOptions(profile, "/elsewhere", "/ws")));
  assert.ok(!isSecretPath("/ws/app/config/other.json", opts));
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

test("redact masks the credentials of a scheme://user:pass@host URL and keeps scheme and host", () => {
  const pw = "pa" + "ss";
  assert.equal(redact("at redis://user:" + pw + "@host:6379/0 now"), "at redis://[redacted]@host:6379/0 now");
  assert.equal(redact("postgres://:" + pw + "@db.contoso.example/app"), "postgres://[redacted]@db.contoso.example/app");
  assert.equal(redact("mongodb+srv://u:" + pw + "@a.example,b.example"), "mongodb+srv://[redacted]@a.example,b.example");
  for (const clean of ["https://contoso.example:8443/a", "mailto:user@contoso.example", "https://user@contoso.example/", "a:b@c"]) {
    assert.equal(redact(clean), clean);
  }
});

test("redact leaves no fragment of overlapping matches", () => {
  const hdr = "-----BEGIN " + "RSA PRIVATE KEY-----";
  assert.equal(redact("a " + hdr + " b"), "a [redacted]");
  const both = "Pass" + "word=" + rep("q", 12) + "ey" + "J" + rep("a", 12) + ".ey" + "J" + rep("b", 12) + "." + rep("c", 12);
  assert.ok(!/q{4}|a{4}|c{4}/.test(redact(both)));
});

test("isSecretPath fails closed when opts is null", () => {
  assert.equal(isSecretPath("/r/.env", null), true);
  assert.equal(isSecretPath("/r/readme.md", null), false);
});

test("extra globs see through unnormalised paths that do not exist", () => {
  const o = { extraGlobs: ["deploy/*.json"], workspaceRoot: "/ws" };
  assert.ok(isSecretPath("/ws/./deploy/a.json", o));
  assert.ok(isSecretPath("/ws/x/../deploy/a.json", o));
  assert.ok(isSecretPath("/ws//deploy/a.json", o));
  assert.ok(!isSecretPath("/ws/deploy/../other/a.json", o));
});

test("redact removes a whole PEM block, body and END line", () => {
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
  const blk = "-----BEGIN " + "RSA PRIVATE KEY-----\n" + body + "\n" + "-----END " + "RSA PRIVATE KEY-----";
  const out = redact(blk + "\nafter");
  assert.equal(out, "[redacted]\nafter");
  assert.ok(!out.includes(body));
  const cert = "-----BEGIN " + "CERTIFICATE-----\n" + body + "\n-----END " + "CERTIFICATE-----";
  assert.equal(redact("a " + cert + " b"), "a [redacted] b");
});

test("redact with no END line redacts to the end of the input", () => {
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC";
  assert.equal(redact("x\n-----BEGIN " + "PRIVATE KEY-----\n" + body + "\nmore"), "x\n[redacted]");
});

test("redact is linear on JWT-like input and still redacts a JWT", () => {
  const t0 = Date.now();
  redact("eyJ".repeat(3e4));
  assert.ok(Date.now() - t0 < 500, "took " + (Date.now() - t0) + " ms");
  const jwt = "ey" + "J" + "a".repeat(12) + ".ey" + "J" + "b".repeat(12) + "." + "c".repeat(12);
  assert.equal(redact("t " + jwt + " u"), "t [redacted] u");
});

test("redact handles two distinct ranges and a partial overlap", () => {
  const k = "Account" + "Key=" + "a".repeat(20);
  assert.equal(redact(k + ";" + k), "[redacted];[redacted]");
  // a connection-string key running into a JWT: one merged range, no fragment
  const jwt = "ey" + "J" + "a".repeat(12) + ".ey" + "J" + "b".repeat(12) + "." + "c".repeat(12);
  const mixed = "Pass" + "word=" + "z".repeat(10) + "!" + jwt;
  const out = redact("[" + mixed + "]");
  assert.ok(!/z{4}|a{4}|b{4}|c{4}/.test(out));
});

test("a file not yet created under a linked directory matches an extra glob through the real path", (t) => {
  const ws = tempDir("webrig-sec-", t);
  writeTree(ws, { "deploy/keep.txt": "" });
  const link = ws + "-link";
  try { symlinkSync(join(ws, "deploy"), link, process.platform === "win32" ? "junction" : "dir"); }
  catch (e) { if (e.code === "EPERM") return t.skip("symlink not permitted"); throw e; }
  t.after(() => { try { rmSync(link, { recursive: false, force: true }); } catch { /* ignore */ } });
  const o = { extraGlobs: ["deploy/*.secret.json"], workspaceRoot: ws };
  assert.ok(isSecretPath(join(link, "new.secret.json"), o));
  assert.ok(!isSecretPath(join(link, "new.json"), o));
});
