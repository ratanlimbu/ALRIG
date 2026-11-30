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
//   9  PART_IDS equal the DESIGN.md 6.3 table; guard.mjs INLINE regexes equal INLINE_SECRET_REGEXES
//
// Checks 5 and 9 are negative-tested by a self-test before they run on the repository.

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
if (manifest && manifest.name && manifest.name !== "webrig") fail("1", `plugin.json name is ${manifest.name}, expected webrig`);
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
/** Lines of content: a final newline does not start another line. */
const lineCount = (text) => text.split(/\r?\n/).length - (/\r?\n$/.test(text) ? 1 : 0);
if (lineCount("a\nb\n") !== 2 || lineCount("a\nb") !== 2 || lineCount("a\r\n") !== 1) fail("3", "self-test: lineCount is off");
const BUDGETS = [
  [/skills[\/][^\/]+[\/]SKILL\.md$/, 150],
  [/commands[\/][^\/]+\.md$/, 40],
];
for (const f of files) {
  for (const [re, max] of BUDGETS) {
    if (!re.test(f)) continue;
    const n = lineCount(readFileSync(f, "utf8"));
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
const STATIC_IMPORT = /^\s*(import(\s|["'{*])|export\b.*\bfrom\s*["']|\}\s*from\s*["'])/;
const staticImportLines = (text) =>
  text.split(/\r?\n/).flatMap((line, i) => (STATIC_IMPORT.test(line) ? [i + 1] : []));
{
  const guard = join(PLUGIN, "scripts", "guard.mjs");
  if (existsSync(guard)) {
    for (const n of staticImportLines(readFileSync(guard, "utf8"))) fail("5", `${rel(guard)}:${n} has a static import`);
  }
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

// 9 ------------------------------------------------------------ part ids and inline secret regexes
const SAMPLE_NAMES = [".env", ".env.local", ".env.example", "a.PublishSettings", "a.pfx", "a.p12", "a.pem",
  "a.key", "local.settings.json", "appsettings.Production.json", ".npmrc", "a.ts"];

function tablePartIds(design) {
  const ids = [];
  for (const line of design.split(/\r?\n/)) {
    const m = line.match(/^\|\s*S[1-9]\s*\|(.*)\|\s*$/);
    if (m) ids.push(...[...m[1].matchAll(/`([^`]+)`/g)].map((x) => x[1]));
  }
  return ids;
}

function guardInlineRegexes(guardText) {
  const m = guardText.match(/const INLINE = \[([\s\S]*?)\];/);
  if (!m) return null;
  return [...m[1].matchAll(/\/([^/\n]+)\/([a-z]*)/g)].map((x) => new RegExp(x[1], x[2]));
}

/** Returns a list of problems; empty means check 9 passes. */
function check9(designText, partIds, guardText, secretRegexes) {
  const out = [];
  const table = tablePartIds(designText);
  if (table.length !== partIds.length || table.some((id, i) => id !== partIds[i])) {
    const missing = table.filter((id) => !partIds.includes(id));
    const extra = partIds.filter((id) => !table.includes(id));
    out.push(`PART_IDS differ from the DESIGN.md 6.3 table (${table.length} vs ${partIds.length}; missing ${missing.join(",") || "none"}; extra ${extra.join(",") || "none"}; or order)`);
  }
  const inline = guardInlineRegexes(guardText);
  if (!inline) return [...out, "guard.mjs has no `const INLINE = [...]` array"];
  if (inline.length !== secretRegexes.length || inline.some((r, i) => r.source !== secretRegexes[i].source || r.flags !== secretRegexes[i].flags)) {
    out.push("guard.mjs INLINE regexes differ from INLINE_SECRET_REGEXES in source or flags");
  }
  for (const n of SAMPLE_NAMES) {
    if (inline.some((r) => r.test(n)) !== secretRegexes.some((r) => r.test(n))) out.push(`guard.mjs INLINE and INLINE_SECRET_REGEXES disagree on ${n}`);
  }
  return out;
}

{
  // Negative self-tests: the checks must catch what they claim to catch.
  const bad5 = ['import{a}from"x";', "import'x';", 'import"x";', 'import * as a from "x";', 'export * from "x";',
    'export{a}from"x";', '} from "x";'];
  for (const line of bad5) if (!staticImportLines(line).length) fail("5", `self-test: static import not caught: ${line}`);
  for (const line of ['const m = await import("x");', "// import a from 'x'", "  import('x');", "const importer = 1;", "import.meta.url;"]) {
    if (staticImportLines(line).length) fail("5", `self-test: false positive: ${line}`);
  }
  const t = "| S1 | `a.x`, `a.y` |\n| S2 | `b.x` |\n";
  const g = "const INLINE = [/^env/i, /pem$/];";
  const r = [/^env/i, /pem$/];
  if (check9(t, ["a.x", "a.y", "b.x"], g, r).length) fail("9", "self-test: a consistent set was rejected");
  if (!check9(t, ["a.x", "b.x", "a.y"], g, r).length) fail("9", "self-test: reordered ids not caught");
  if (!check9(t, ["a.x", "a.y"], g, r).length) fail("9", "self-test: missing id not caught");
  if (!check9(t, ["a.x", "a.y", "b.x"], g, [r[0], /pem$/i]).length) fail("9", "self-test: flag drift not caught");
  if (!check9(t, ["a.x", "a.y", "b.x"], "const INLINE = [/^env/i, /pfx$/];", r).length) fail("9", "self-test: regex drift not caught");
}
{
  const designPath = join(ROOT, "docs", "webrig", "DESIGN.md");
  const idsPath = join(PLUGIN, "scripts", "lib", "part-ids.mjs");
  const secretsPath = join(PLUGIN, "scripts", "lib", "secrets.mjs");
  const guardPath = join(PLUGIN, "scripts", "guard.mjs");
  if ([designPath, idsPath, secretsPath, guardPath].every(existsSync)) {
    const { PART_IDS } = await import(pathToFileURL(idsPath).href);
    const { INLINE_SECRET_REGEXES } = await import(pathToFileURL(secretsPath).href);
    for (const p of check9(readFileSync(designPath, "utf8"), PART_IDS, readFileSync(guardPath, "utf8"), INLINE_SECRET_REGEXES)) fail("9", p);
  } else {
    fail("9", "DESIGN.md, part-ids.mjs, secrets.mjs or guard.mjs is missing");
  }
}

if (failures.length) {
  console.error("webrig lint: FAILED");
  for (const f of failures) console.error("  " + f);
  process.exit(1);
}
console.log("webrig lint: OK");
