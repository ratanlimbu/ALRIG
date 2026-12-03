import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { FIXTURES, PLUGIN, materialise, runNode, tempDir, initRepo, writeTree } from "./helpers.mjs";
import { detect } from "../../plugins/webrig/scripts/detect.mjs";

const DETECT = join(PLUGIN, "scripts", "detect.mjs");
// The fixture .env holds this value and the publish profile carries it as a name; neither may be printed.
const SECRET_VALUE = "do-not-print";

// Fixture name -> the profile repo inside it ("." = the fixture root is the repo).
const FIXTURE_REPOS = { "spa-api": ".", "spa-direct": ".", integration: ".", platform: "contoso-api" };

/** Replace the temp root (native and POSIX forms) with <root> in every string. */
function normalise(value, root) {
  const forms = [root, root.replace(/\\/g, "/")];
  if (typeof value === "string") return forms.reduce((s, f) => s.split(f).join("<root>"), value);
  if (Array.isArray(value)) return value.map((v) => normalise(v, root));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalise(v, root)]));
  }
  return value;
}

function expected(name) {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.expected.json`), "utf8"));
}

for (const [name, repo] of Object.entries(FIXTURE_REPOS)) {
  test(`detect on the ${name} fixture gives the golden proposal`, (t) => {
    const root = materialise(name, t);
    const out = detect(join(root, repo));
    assert.deepEqual(normalise(out, root), expected(name));
    const text = JSON.stringify(out);
    assert.ok(!text.includes(SECRET_VALUE), "the output contains the content of a secret file");
    assert.ok(!text.includes("CONTOSO_SECRET"), "the output contains a secret file's variable name");
  });

  test(`the CLI prints the ${name} proposal as two-space JSON and nothing secret`, (t) => {
    const root = materialise(name, t);
    const r = runNode(DETECT, [join(root, repo)]);
    assert.equal(r.code, 0, r.stderr);
    const parsed = JSON.parse(r.stdout);
    assert.equal(r.stdout, JSON.stringify(parsed, null, 2) + "\n");
    assert.deepEqual(normalise(parsed, root), expected(name));
    assert.ok(!r.stdout.includes(SECRET_VALUE) && !r.stderr.includes(SECRET_VALUE));
  });
}

test("the CLI scans the current directory when no directory is given", (t) => {
  const root = materialise("integration", t);
  const r = runNode(DETECT, [], { cwd: root });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(normalise(JSON.parse(r.stdout), root), expected("integration"));
});

test("the CLI exits 2 for a directory that does not exist", (t) => {
  const r = runNode(DETECT, [join(tempDir("wr-detect-", t), "missing")]);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /does not exist/);
});

test("materialise restores renamed files, drops markers and makes each marked directory a repo", (t) => {
  const root = materialise("spa-api", t);
  assert.ok(existsSync(join(root, ".gitignore")));
  assert.ok(!existsSync(join(root, "_gitignore")));
  assert.ok(!existsSync(join(root, ".webrig-repo")));
  assert.ok(existsSync(join(root, ".git")));
  const tracked = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8" });
  assert.ok(!tracked.split("\n").includes(".env"), ".env is committed in the fixture repo");
  const platform = materialise("platform", t);
  for (const repo of ["contoso-web", "contoso-api", "contoso-bc-app", "contoso-bc-host"]) {
    assert.ok(existsSync(join(platform, repo, ".git")), repo);
  }
  assert.ok(!existsSync(join(platform, ".git")));
});

test("a committed secret file is never read: no BC call, source or register comes from one", (t) => {
  const ws = tempDir("wr-detect-", t);
  const envName = ".e" + "nv";
  initRepo(ws, {
    "package.json": JSON.stringify({ dependencies: { express: "^4.21.0" } }),
    [`src/${envName}.ts`]: "export const url = \"/api/v2.0/companies\";\n",
    [`docs/${envName}.architecture.md`]: "| D1 | a |\n| D2 | b |\n| D3 | c |\n",
  });
  const { proposal, evidence } = detect(ws);
  assert.equal(proposal.bc, null, "a BC call was read from a secret file");
  assert.deepEqual(proposal.architecture, { sources: [], adrDir: null, registers: {} });
  assert.equal(proposal.level, "app");
  const text = JSON.stringify(evidence);
  assert.ok(!text.includes(`${envName}.ts`) && !text.includes(`${envName}.architecture`), text);
});

test("an ADR-directory file that is an architecture source and holds a decision register gives platform", (t) => {
  for (const [rows, pattern] of [
    [["D1", "D2", "D3"], "^D\\d+$"],
    [["ADR-1", "ADR-2", "ADR-3"], "^ADR-\\d+$"],
  ]) {
    const ws = tempDir("wr-detect-", t);
    initRepo(ws, {
      "package.json": JSON.stringify({ dependencies: { express: "^4.21.0" } }),
      "docs/adr/0001-record-architecture.md": "# Record architecture decisions\n\n" +
        rows.map((id) => `| ${id} | a decision |`).join("\n") + "\n",
    });
    const { proposal, evidence } = detect(ws);
    assert.deepEqual(proposal.architecture.sources, [{ path: "api:docs/adr/0001-record-architecture.md", describes: null }]);
    assert.equal(proposal.architecture.registers.decisions, pattern);
    assert.equal(proposal.level, "platform");
    assert.equal(evidence["/level"], "Decision register in api:docs/adr/0001-record-architecture.md");
  }
});

test("the secret-file walk stops at its entry budget and says so", (t) => {
  const ws = tempDir("wr-detect-", t);
  initRepo(join(ws, "fabrikam-api"), { "package.json": JSON.stringify({ name: "fabrikam-api" }) });
  initRepo(join(ws, "fabrikam-bc"), { "app.json": JSON.stringify({ name: "Fabrikam Core", publisher: "Fabrikam", idRanges: [] }) });
  initRepo(join(ws, "fabrikam-bc2"), { "app.json": JSON.stringify({ name: "Fabrikam Core", publisher: "Fabrikam", idRanges: [] }) });
  writeTree(ws, { "zz-deploy/app.PublishSettings": "<publishData />\n", ".cache/b.pfx": "x\n" });
  const full = detect(join(ws, "fabrikam-api"));
  assert.deepEqual(full.proposal.secrets.files, ["zz-deploy/app.PublishSettings"], "a dot-directory was walked");
  assert.equal(full.evidence["/secrets/files"], undefined);
  const cut = detect(join(ws, "fabrikam-api"), { secretWalkEntries: 3 });
  assert.deepEqual(cut.proposal.secrets.files, []);
  assert.equal(cut.evidence["/secrets/files"], "The secret-file search stopped after 3 entries; files beyond them were not checked");
});

test("pnpm-workspace.yaml packages give tierPaths", (t) => {
  const ws = tempDir("wr-detect-", t);
  initRepo(ws, {
    "package.json": JSON.stringify({ name: "contoso", scripts: { build: "tsc -b" } }),
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "pnpm-workspace.yaml": "packages:\n  - 'web'\n  - \"server\"\n",
    "web/package.json": JSON.stringify({ dependencies: { react: "^18.3.1" } }),
    "server/package.json": JSON.stringify({ dependencies: { express: "^4.21.0" } }),
  });
  const { proposal, evidence } = detect(ws);
  assert.deepEqual(proposal.repos, [
    { id: "app", path: ".", tiers: ["spa", "api"], tierPaths: { spa: "web", api: "server" } },
  ]);
  assert.equal(evidence["/repos/0/tierPaths"], "pnpm-workspace.yaml packages: web, server");
  assert.deepEqual(proposal.commands, { app: { build: "npm run build", audit: "pnpm audit --prod" } });
  assert.equal(proposal.shape, "spa-api");
  assert.equal(proposal.level, "app");
});

test("an editor workspace file and a file: dependency name sibling repos; a non-repo folder is not one", (t) => {
  const ws = tempDir("wr-detect-", t);
  initRepo(join(ws, "fabrikam-web"), { "package.json": JSON.stringify({ dependencies: { react: "^18.3.1" } }) });
  initRepo(join(ws, "fabrikam-lib"), { "package.json": JSON.stringify({ name: "fabrikam-lib" }) });
  initRepo(join(ws, "fabrikam-api"), {
    "package.json": JSON.stringify({ dependencies: { express: "^4.21.0", "fabrikam-lib": "file:../fabrikam-lib" } }),
    "fabrikam.code-workspace": "{\n  // folders\n  \"folders\": [{ \"path\": \".\" }, { \"path\": \"../fabrikam-web\" }, { \"path\": \"../notes\" },],\n}\n",
  });
  const { proposal, evidence } = detect(join(ws, "fabrikam-api"));
  assert.deepEqual(proposal.repos.map((r) => [r.id, r.path]), [
    ["api", "."], ["app", "../fabrikam-lib"], ["web", "../fabrikam-web"],
  ]);
  assert.equal(proposal.workspaceRoot, "..");
  assert.equal(evidence["/repos/1"], "package.json dependency fabrikam-lib: file:../fabrikam-lib");
  assert.equal(evidence["/repos/2"], "fabrikam.code-workspace folder ../fabrikam-web");
  assert.equal(proposal.shape, "spa-api");
  assert.equal(proposal.level, "product");
});
