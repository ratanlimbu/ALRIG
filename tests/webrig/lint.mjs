#!/usr/bin/env node
// Structural verification for WEBRIG. Run: node tests/webrig/lint.mjs
//
//   1  marketplace.json / plugin.json parse and carry name and version
//   2  each command names, via "Load the `webrig:<skill>` skill", the skill the design maps it to
//   3  no SKILL.md or command exceeds its line budget
//   4  no `Abc` / `ABC` word ships under plugins/webrig/
//   5  scripts/guard.mjs has no static import
//   6  every script hooks.json names exists
//   7  every skill's `version:` equals the plugin version
//   8  SECRET_PATTERNS ids and gitleaks-web.toml rule ids agree

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PLUGIN = join(ROOT, "plugins", "webrig");
const failures = [];
const fail = (check, msg) => failures.push(`${check}: ${msg}`);
const rel = (p) => relative(ROOT, p).split(sep).join("/");

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === ".git" || entry === "node_modules") continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

function readJson(check, p) {
  try {
    return JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    fail(check, `${rel(p)} does not parse: ${e.message}`);
    return null;
  }
}

function frontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].trim();
  }
  return out;
}

const files = walk(PLUGIN);

// 1 ------------------------------------------------------------ manifests
const manifest = readJson("1", join(PLUGIN, ".claude-plugin", "plugin.json"));
for (const k of ["name", "version"]) {
  if (manifest && !manifest[k]) fail("1", `plugin.json has no ${k}`);
}
const market = readJson("1", join(ROOT, ".claude-plugin", "marketplace.json"));
if (market) {
  if (!market.name) fail("1", "marketplace.json has no name");
  const entry = (market.plugins || []).find((p) => p.name === "webrig");
  if (!entry) fail("1", "marketplace.json does not list webrig");
  else if (entry.source !== "./plugins/webrig") fail("1", `marketplace source is ${entry.source}`);
}
const version = manifest && manifest.version;

// 2 ------------------------------------------------------------ command -> skill map
const COMMAND_SKILL = { scan: "web-profile", check: "web-review", audit: "web-review" };
for (const f of files.filter((p) => /commands[\/][^\/]+\.md$/.test(p))) {
  const name = f.split(/[\/]/).pop().replace(/\.md$/, "");
  const want = COMMAND_SKILL[name];
  if (!want) continue;
  const m = readFileSync(f, "utf8").match(/Load the `webrig:([a-z0-9-]+)` skill/);
  if (!m) fail("2", `${rel(f)} does not say "Load the \`webrig:<skill>\` skill"`);
  else if (m[1] !== want) fail("2", `${rel(f)} loads webrig:${m[1]}, expected webrig:${want}`);
}

// 3 ------------------------------------------------------------ line budgets
const BUDGETS = [
  [/skills[\/][^\/]+[\/]SKILL\.md$/, 150],
  [/commands[\/][^\/]+\.md$/, 40],
];
for (const f of files) {
  for (const [re, max] of BUDGETS) {
    if (!re.test(f)) continue;
    const n = readFileSync(f, "utf8").split(/\r?\n/).length;
    if (n > max) fail("3", `${rel(f)} has ${n} lines, budget ${max}`);
  }
}

// 4 ------------------------------------------------------------ nothing product-specific
for (const f of files) {
  if (!/\.(md|json|mjs|js|txt|toml|ya?ml)$/i.test(f)) continue;
  const m = readFileSync(f, "utf8").match(/\b(Abc|ABC)\b/);
  if (m) fail("4", `${rel(f)} contains "${m[1]}"`);
}

// 5 ------------------------------------------------------------ guard has no static import
const guard = join(PLUGIN, "scripts", "guard.mjs");
if (existsSync(guard)) {
  readFileSync(guard, "utf8").split(/\r?\n/).forEach((line, i) => {
    if (/^\s*import\s/.test(line)) fail("5", `${rel(guard)}:${i + 1} has a static import`);
  });
}

// 6 ------------------------------------------------------------ hook scripts exist
const hooksPath = join(PLUGIN, "hooks", "hooks.json");
const hooks = readJson("6", hooksPath);
if (hooks) {
  const text = JSON.stringify(hooks);
  const seen = new Set();
  for (const m of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_./-]+)/g)) seen.add(m[1]);
  for (const s of seen) {
    if (!existsSync(join(PLUGIN, ...s.split("/")))) fail("6", `hooks.json names ${s}, which does not exist`);
  }
}

// 7 ------------------------------------------------------------ skill versions
for (const f of files.filter((p) => /skills[\/][^\/]+[\/]SKILL\.md$/.test(p))) {
  const fm = frontmatter(readFileSync(f, "utf8"));
  if (!fm || fm.version !== version) {
    fail("7", `${rel(f)} has version ${fm ? fm.version : "(no frontmatter)"}, plugin is ${version}`);
  }
}

// 8 ------------------------------------------------------------ secret patterns match gitleaks rules
{
  const secretsPath = join(PLUGIN, "scripts", "lib", "secrets.mjs");
  const tomlPath = join(PLUGIN, "config", "gitleaks-web.toml");
  if (existsSync(secretsPath) && existsSync(tomlPath)) {
    const mod = await import(pathToFileURL(secretsPath).href);
    const ids = new Set(mod.SECRET_PATTERNS.map((p) => p.id));
    const tomlIds = new Set([...readFileSync(tomlPath, "utf8").matchAll(/^id\s*=\s*"([a-z0-9-]+)"/gm)].map((m) => m[1]));
    for (const id of ids) {
      if (!tomlIds.has(id)) fail("8", `secrets.mjs has pattern ${id}, which gitleaks-web.toml lacks`);
    }
    for (const id of tomlIds) {
      if (!ids.has(id)) fail("8", `gitleaks-web.toml has rule ${id}, which secrets.mjs lacks`);
    }
  } else {
    fail("8", "scripts/lib/secrets.mjs or config/gitleaks-web.toml is missing");
  }
}

if (failures.length) {
  console.error("webrig lint: FAILED");
  for (const f of failures) console.error("  " + f);
  process.exit(1);
}
console.log("webrig lint: OK");
