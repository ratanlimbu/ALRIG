#!/usr/bin/env node
// Structural verification for ALRIG. Run: node tests/lint.mjs
//
// Checks §12 of docs/DESIGN.md:
//   1  marketplace.json / plugin.json parse and carry required fields
//   2  every command references a skill that exists, and is permitted the tool that loads it
//   3  no agent frontmatter pins a model, and no agent may spawn further agents
//   4  every relative markdown link resolves
//   5  no SKILL.md, agent or command exceeds its line budget
//   6  nothing customer-specific ships — §3.1's guarantee, enforced rather than promised
//   7  the golden-profile comparison actually detects a difference
//   8  every reference file is reachable from its skill, and every one a skill names exists
//   9  adapted third-party content ships with its licence notice
//  10  every golden profile has one shape and the documented schema version
//  11  every script the hook, a skill or another script names exists, and every script is named
//  12  the write guard's secret rules and the shipped gitleaks rules agree
//
// tests/scripts.test.ps1 executes the scripts themselves; this file only checks structure.

import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { diffProfiles } from "./profile-diff.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = join(ROOT, "plugins", "alrig");

const failures = [];
const notes = [];
const fail = (check, msg) => failures.push(`${check}: ${msg}`);

// Everything the plugin is allowed to say by way of example. Fictional, and confined to
// docs/ and tests/ — never inside plugins/. Adding to these lists is a deliberate act.
const ALLOWED_EXAMPLE_NAMES = [
  "Contoso Warehouse Ext",
  "Contoso Core",
  "Contoso",
  "Fabrikam Field Service Test",
  "Fabrikam Field Service",
  "Fabrikam Core",
  "Fabrikam",
];
const ALLOWED_EXAMPLE_IDS = new Set([
  "50100", "50149", "50200", "50201", "50299", "50300", "50349",
]);

// Budgets are per-file context cost, and raising one is a deliberate act recorded in DESIGN
// §12 — never a reflex when a file grows. al-conventions/SKILL.md keeps the tightest of them
// because it is the only file here that must stay an index: its whole job is to keep eight
// reference bodies out of context until one is reached for.
const LINE_BUDGETS = [
  [/skills[\\/]al-conventions[\\/]SKILL\.md$/, 60],
  [/skills[\\/][^\\/]+[\\/]SKILL\.md$/, 150],
  [/agents[\\/][^\\/]+\.md$/, 110],
  [/commands[\\/][^\\/]+\.md$/, 40],
];

// ---------------------------------------------------------------- helpers

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === ".git" || entry === "node_modules") continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const rel = (p) => relative(ROOT, p).split(sep).join("/");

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

function readJson(path, check) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    fail(check, `${rel(path)} does not parse — ${e.message}`);
    return null;
  }
}

const allFiles = walk(ROOT);
const textFiles = allFiles.filter((p) => /\.(md|json|jsonc|mjs|js|al|txt|ps1|psm1|sh|toml)$/i.test(p));

// ------------------------------------------------- 1. manifests

const marketplacePath = join(ROOT, ".claude-plugin", "marketplace.json");
const pluginPath = join(PLUGIN, ".claude-plugin", "plugin.json");

if (!existsSync(marketplacePath)) fail("manifests", "missing .claude-plugin/marketplace.json");
if (!existsSync(pluginPath)) fail("manifests", "missing plugins/alrig/.claude-plugin/plugin.json");

const marketplace = existsSync(marketplacePath) ? readJson(marketplacePath, "manifests") : null;
const plugin = existsSync(pluginPath) ? readJson(pluginPath, "manifests") : null;

if (marketplace) {
  for (const field of ["name", "description", "owner", "plugins"]) {
    if (!marketplace[field]) fail("manifests", `marketplace.json has no "${field}"`);
  }
  for (const entry of marketplace.plugins ?? []) {
    if (!entry.name) fail("manifests", "a marketplace plugin entry has no name");
    if (!entry.description) fail("manifests", `plugin "${entry.name}" has no description`);
    if (typeof entry.source === "string") {
      const target = resolve(ROOT, entry.source);
      if (!existsSync(join(target, ".claude-plugin", "plugin.json")))
        fail("manifests", `plugin "${entry.name}" source "${entry.source}" has no plugin.json`);
    }
  }
}

if (plugin) {
  for (const field of ["name", "description", "version", "license"]) {
    if (!plugin[field]) fail("manifests", `plugin.json has no "${field}"`);
  }
}

// ------------------------------------------------- 2. commands reference real skills/agents

const skillsDirEarly = join(PLUGIN, "skills");
const agentsDirEarly = join(PLUGIN, "agents");
const knownSkills = new Set(
  existsSync(skillsDirEarly)
    ? readdirSync(skillsDirEarly).filter((d) =>
        existsSync(join(skillsDirEarly, d, "SKILL.md")))
    : []
);
const knownAgents = new Set(
  existsSync(agentsDirEarly)
    ? readdirSync(agentsDirEarly)
        .filter((f) => f.endsWith(".md"))
        .map((f) => f.replace(/\.md$/, ""))
    : []
);

const commandDir = join(PLUGIN, "commands");
const commandFiles = existsSync(commandDir)
  ? readdirSync(commandDir).filter((f) => f.endsWith(".md")).map((f) => join(commandDir, f))
  : [];

if (commandFiles.length === 0) fail("commands", "no command files found");

for (const file of commandFiles) {
  const text = readFileSync(file, "utf8");
  const fm = frontmatter(text);
  if (!fm) {
    fail("commands", `${rel(file)} has no frontmatter`);
  } else if (!fm.description) {
    fail("commands", `${rel(file)} has no description`);
  }

  // A command whose body reaches for a skill or an agent must be permitted the tool that
  // does it. `allowed-tools` is a whitelist: a command that says "load the skill" without
  // listing `Skill` is a command that cannot do the only thing it exists to do, and the
  // failure is silent at run time.
  let wantsSkill = false;
  let wantsAgent = false;
  for (const m of text.matchAll(/`alrig:([a-z0-9-]+)`/g)) {
    const name = m[1];
    if (knownSkills.has(name)) wantsSkill = true;
    else if (knownAgents.has(name)) wantsAgent = true;
    else
      fail("commands", `${rel(file)} references "alrig:${name}", which is neither a skill nor an agent`);
  }

  // The subagent-dispatch tool is named Task in every allowed-tools list across the official
  // marketplace, and Agent in this client's own tool listing. Which one a given Claude Code
  // build honours is not something this repository can determine, so the commands list both:
  // an unrecognised name in a whitelist is inert, and a missing one silently blocks the only
  // thing the command exists to do.
  const allowed = (fm?.["allowed-tools"] ?? "").split(",").map((t) => t.trim());
  if (allowed.length && allowed[0] !== "") {
    if (wantsSkill && !allowed.includes("Skill"))
      fail("commands", `${rel(file)} loads a skill but its allowed-tools omits "Skill"`);
    if (wantsAgent && !(allowed.includes("Agent") && allowed.includes("Task")))
      fail(
        "commands",
        `${rel(file)} dispatches an agent but its allowed-tools does not list both "Agent" and "Task"`
      );
  } else if (wantsSkill || wantsAgent) {
    fail("commands", `${rel(file)} reaches for a skill or agent but declares no allowed-tools`);
  }
}

// Every skill and agent must be reachable from somewhere, or it is dead weight that no
// command can ever load. This is the plugin's own version of the reachability check it
// makes stage 3 perform on AL.
const pluginMarkdown = walk(PLUGIN)
  .filter((p) => p.endsWith(".md"))
  .map((p) => [p, readFileSync(p, "utf8")]);

for (const name of [...knownSkills, ...knownAgents]) {
  const ownFile = (p) =>
    p.endsWith(join("skills", name, "SKILL.md")) || p.endsWith(join("agents", `${name}.md`));
  const referenced = pluginMarkdown.some(
    ([p, text]) => !ownFile(p) && text.includes(`alrig:${name}`)
  );
  if (!referenced)
    fail("commands", `"${name}" is referenced by nothing — no command or skill can reach it`);
}

// ------------------------------------------------- 3. agents

const agentDir = join(PLUGIN, "agents");
const agentFiles = existsSync(agentDir)
  ? readdirSync(agentDir).filter((f) => f.endsWith(".md")).map((f) => join(agentDir, f))
  : [];

for (const file of agentFiles) {
  const fm = frontmatter(readFileSync(file, "utf8"));
  if (!fm) {
    fail("agents", `${rel(file)} has no frontmatter`);
    continue;
  }
  if (!fm.name) fail("agents", `${rel(file)} has no name`);
  if (!fm.description) fail("agents", `${rel(file)} has no description`);
  if (fm.model !== undefined && fm.model !== "inherit")
    fail("agents", `${rel(file)} pins model "${fm.model}" — subagents must inherit the session's model`);
  if (fm.effort === undefined)
    fail("agents", `${rel(file)} sets no effort — §10 requires a reduced, explicit budget`);
  // Both spellings, for the same reason the command check accepts both: an agent granted
  // either one can spawn further agents, and §10 says none of them may.
  if (fm.tools && /\b(Agent|Task)\b/.test(fm.tools))
    fail(
      "agents",
      `${rel(file)} grants the ${/\bAgent\b/.test(fm.tools) ? "Agent" : "Task"} tool — subagents may not spawn further agents`
    );
}

// ------------------------------------------------- 4. relative links resolve

for (const file of allFiles.filter((p) => p.endsWith(".md"))) {
  const text = readFileSync(file, "utf8");
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = m[1].trim();
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const clean = target.split("#")[0];
    if (!clean) continue;
    if (!existsSync(resolve(dirname(file), clean)))
      fail("links", `${rel(file)} links to "${target}", which does not exist`);
  }
}

// ------------------------------------------------- 5. line budgets

for (const file of walk(PLUGIN)) {
  if (!file.endsWith(".md")) continue;
  const budget = LINE_BUDGETS.find(([re]) => re.test(file));
  if (!budget) continue;
  const lines = readFileSync(file, "utf8").split(/\r?\n/).length;
  if (lines > budget[1])
    fail("budgets", `${rel(file)} is ${lines} lines, over its budget of ${budget[1]}`);
}

// ------------------------------------------------- 6. nothing customer-specific ships
//
// Two rules, because the guarantee has two halves. The shipped plugin carries no example at
// all; the repository's examples are fictional ones that are declared above.

const GUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ID_LIKE = /\b\d{5,8}\b/g;

for (const file of textFiles) {
  const relPath = rel(file);
  // Planning artifacts (plans, SDD working files) quote figures and SHAs; they are not examples.
  if (/^(\.superpowers|docs\/superpowers)\//.test(relPath)) continue;
  const shipped = relPath.startsWith("plugins/");
  const raw = readFileSync(file, "utf8");
  const text = raw.replace(GUID, "");

  for (const m of text.matchAll(ID_LIKE)) {
    const id = m[0];
    if (shipped) {
      fail("purity", `${relPath} contains the object-ID-like literal ${id} — shipped files carry no IDs`);
    } else if (!ALLOWED_EXAMPLE_IDS.has(id)) {
      fail("purity", `${relPath} contains ${id}, which is not a declared fictional example ID`);
    }
  }

  if (shipped) {
    for (const name of ALLOWED_EXAMPLE_NAMES) {
      if (text.includes(name))
        fail("purity", `${relPath} names "${name}" — examples belong in docs/ and tests/, never in plugins/`);
    }
  }
}

// Every app.json anywhere in the repository must be a declared fictional one.
for (const file of allFiles.filter((p) => p.endsWith("app.json"))) {
  const app = readJson(file, "purity");
  if (!app) continue;
  for (const field of ["name", "publisher"]) {
    const value = app[field];
    if (value && !ALLOWED_EXAMPLE_NAMES.includes(value))
      fail("purity", `${rel(file)} has ${field} "${value}", which is not a declared fictional example`);
  }
}

// ------------------------------------------------- 7. the golden comparison detects a difference
//
// Check 7 verifies check 7's own instrument. The comparison this replaced looked like it
// worked and compared nothing below the top level, so a fixture with a wrong build command
// passed for the whole life of the test. A checker that cannot fail is indistinguishable from
// one that passes, and nothing else here would have noticed.
//
// Each case corrupts a real golden profile in one place and asserts the diff catches exactly
// that path. Cases live here rather than in profile-diff.mjs so that running the lint runs
// them, and nobody has to remember a second command.

{
  const goldenPath = join(ROOT, "tests", "fixtures", "tiny-pte", "expected-profile.json");
  const golden = existsSync(goldenPath) ? readJson(goldenPath, "profile-diff") : null;

  if (!golden) {
    fail("profile-diff", "tiny-pte/expected-profile.json is missing — the self-test cannot run");
  } else {
    const clone = () => JSON.parse(JSON.stringify(golden));
    const cases = [
      ["identical profiles match", (p) => p, []],
      ["a nested scalar", (p) => { p.build.command = "wrong"; return p; }, ["build.command"]],
      // Replacing a four-element array with a one-element one is reported as the length, the
      // element whose value changed, and the three that went missing — not as one vague
      // "blockOn differs". Which entries a project dropped is the whole question here.
      ["a nested array", (p) => { p.policy.blockOn = ["nonsense"]; return p; },
        ["policy.blockOn.length", "policy.blockOn[0]", "policy.blockOn[1]",
         "policy.blockOn[2]", "policy.blockOn[3]"]],
      ["one element of a nested array", (p) => { p.policy.advisory[2] = "wrong"; return p; },
        ["policy.advisory[2]"]],
      ["a nested enum", (p) => { p.appsource.target = "wrong"; return p; }, ["appsource.target"]],
      ["a value inside an array", (p) => { p.apps[0].prefix = "XXX"; return p; }, ["apps[0].prefix"]],
      ["null replaced by a value", (p) => { p.tests.runCommand = "wrong"; return p; },
        ["tests.runCommand"]],
      ["a field deleted entirely", (p) => { delete p.policy.requireTests; return p; },
        ["policy.requireTests"]],
      ["a field added", (p) => { p.policy.surprise = true; return p; }, ["policy.surprise"]],
      ["array order", (p) => { p.analyzers.reverse(); return p; }, ["analyzers[0]", "analyzers[2]"]],
    ];

    for (const [name, corrupt, expectedPaths] of cases) {
      const paths = diffProfiles(corrupt(clone()), golden).map((d) => d.path).sort();
      const want = [...expectedPaths].sort();
      if (JSON.stringify(paths) !== JSON.stringify(want))
        fail(
          "profile-diff",
          `${name}: diff reported [${paths.join(", ")}], expected [${want.join(", ")}]`
        );
    }

    // `null` and absent are different values, and the profile's whole degrade-loudly design
    // rests on the distinction: a detection step that found nothing writes null, and a field
    // that is merely missing changes the shape every later stage reads by name.
    const nulled = clone();
    const removed = clone();
    delete removed.build.command;
    if (diffProfiles(removed, nulled).length === 0)
      fail("profile-diff", "an absent field compares equal to a null one");
  }
}

// ------------------------------------------------- 8. reference files are reachable
//
// A reference body is loaded only when the SKILL.md that indexes it names it. One that nothing
// names is dead weight nobody will ever read; one that is named but absent is a branch that
// fails the moment it is reached. Commands count as namers, because `go` loads a single
// reference (al-design's triage) without the skill.

const commandText = commandFiles.map((f) => readFileSync(f, "utf8")).join("\n");

for (const skill of knownSkills) {
  const skillPath = join(PLUGIN, "skills", skill, "SKILL.md");
  const skillText = readFileSync(skillPath, "utf8");
  const refDir = join(PLUGIN, "skills", skill, "references");
  const present = existsSync(refDir)
    ? readdirSync(refDir).filter((f) => f.endsWith(".md"))
    : [];

  for (const f of present) {
    const named = `references/${f}`;
    // A command names a reference by its full path, so `triage.md` in one skill can never be
    // satisfied by a command that loads another skill's `triage.md`.
    if (!skillText.includes(named) && !commandText.includes(`skills/${skill}/${named}`))
      fail("references", `skills/${skill}/${named} is named by neither its SKILL.md nor any command`);
  }
  // A path into another skill (`${CLAUDE_PLUGIN_ROOT}/skills/<other>/references/x.md`) is that
  // skill's file, checked by the cross-skill rule below, not a missing file of this one.
  for (const m of skillText.matchAll(/(?<!skills\/[a-z0-9-]+\/)references\/([a-z0-9-]+\.md)/g)) {
    if (!present.includes(m[1]))
      fail("references", `skills/${skill}/SKILL.md names references/${m[1]}, which does not exist`);
  }
}

// A plain relative path in plugin text resolves against the user's working directory, not the
// plugin. `${CLAUDE_PLUGIN_ROOT}` is documented as substituted in skill markdown only — not in
// command markdown — so a command must reach a plugin file by loading a skill, and a skill must
// reach another skill's file through the variable.
for (const file of commandFiles) {
  if (/skills\/[a-z0-9-]+\/references\//.test(readFileSync(file, "utf8")))
    fail("references", `${rel(file)} names a plugin file by path — commands must load a skill instead`);
}
for (const skill of knownSkills) {
  const text = readFileSync(join(PLUGIN, "skills", skill, "SKILL.md"), "utf8");
  for (const m of text.matchAll(/(\S*)skills\/([a-z0-9-]+)\/references\//g)) {
    if (m[2] !== skill && !m[1].endsWith("${CLAUDE_PLUGIN_ROOT}/"))
      fail("references", `skills/${skill}/SKILL.md names skills/${m[2]}/references/ without \${CLAUDE_PLUGIN_ROOT}/`);
  }
}

// ------------------------------------------------- 9. adapted content carries its licence
//
// MIT requires the copyright and permission notice in every copy or substantial portion. A
// credit line is not the notice. Anything under plugins/ that says it was adapted from ALDC
// obliges the notices file to exist and to carry both halves.

const NOTICES = join(PLUGIN, "THIRD-PARTY-NOTICES.md");
const mentionsAldc = pluginMarkdown.some(([p, text]) => p !== NOTICES && /\bALDC\b/.test(text));
if (mentionsAldc) {
  if (!existsSync(NOTICES)) {
    fail("notices", "plugins/ adapts ALDC content but plugins/alrig/THIRD-PARTY-NOTICES.md is missing");
  } else {
    const n = readFileSync(NOTICES, "utf8");
    if (!n.includes("Permission is hereby granted, free of charge"))
      fail("notices", "THIRD-PARTY-NOTICES.md lacks the MIT permission notice");
    if (!n.includes("Javier Armesto González"))
      fail("notices", "THIRD-PARTY-NOTICES.md lacks the upstream copyright holder");
  }
}

// ------------------------------------------------- 10. golden profiles share one shape
//
// Every fixture's golden profile is a profile of the same schema, so every one must carry the
// same object keys at the same paths and the same `version`. A field added to the schema and
// to one fixture only would otherwise pass Test 1 on that fixture and silently go missing on
// the rest. Array contents differ by design; the keys of the objects inside them do not.

{
  const shape = (v, path, out) => {
    if (Array.isArray(v)) { for (const x of v) shape(x, `${path}[]`, out); }
    else if (v !== null && typeof v === "object")
      for (const [k, x] of Object.entries(v)) { out.add(`${path}.${k}`); shape(x, `${path}.${k}`, out); }
    return out;
  };
  const fixturesDir = join(ROOT, "tests", "fixtures");
  const goldens = readdirSync(fixturesDir)
    .map((d) => join(fixturesDir, d, "expected-profile.json"))
    .filter((p) => existsSync(p));
  const docVersion = (readFileSync(join(ROOT, "docs", "PROFILE.md"), "utf8")
    .match(/Profile schema version\. `(\d+)` today/) || [])[1];
  if (!docVersion) fail("golden-shape", "docs/PROFILE.md no longer states the schema version");
  if (goldens.length < 2) fail("golden-shape", "fewer than two golden profiles — nothing to compare");

  // A key inside an array element can only be compared between two fixtures whose array at
  // that path is non-empty in both: `dependencies: []` in one fixture says nothing about the
  // shape of a dependency. `apps[]` is non-empty in every fixture, so its keys always compare.
  const arrayPrefix = (k) => k.slice(0, k.lastIndexOf("[]") + 2);
  const populated = (keys, k) => !k.includes("[]") || keys.some((x) => x.startsWith(arrayPrefix(k) + "."));

  let reference = null;
  for (const p of goldens) {
    const g = readJson(p, "golden-shape");
    if (!g) continue;
    if (String(g.version) !== docVersion)
      fail("golden-shape", `${rel(p)} is version ${g.version}; docs/PROFILE.md says ${docVersion}`);
    const keys = [...shape(g, "", new Set())].sort();
    if (!reference) { reference = [p, keys]; continue; }
    const [refPath, refKeys] = reference;
    for (const k of refKeys)
      if (!keys.includes(k) && populated(keys, k))
        fail("golden-shape", `${rel(p)} lacks ${k}, which ${rel(refPath)} has`);
    for (const k of keys)
      if (!refKeys.includes(k) && populated(refKeys, k))
        fail("golden-shape", `${rel(p)} has ${k}, which ${rel(refPath)} lacks`);
  }
}

// Subagents reach MCP tools by the server key in their names. '/alrig:mcp' registers the AL
// server as `al`, so any other key granted to an agent is a tool that can never exist.
for (const file of agentFiles) {
  const fm = frontmatter(readFileSync(file, "utf8"));
  for (const t of (fm?.tools ?? "").split(",").map((s) => s.trim()))
    if (t.startsWith("mcp__") && !t.startsWith("mcp__al__"))
      fail("agents", `${rel(file)} grants ${t} — agents may only be granted the 'al' server's tools`);
}

// ------------------------------------------------- 11. hooks and scripts resolve
//
// A hook whose script is missing fails on every write it matches, and a skill that names a
// missing script fails the moment it is run. Both are found here instead. Every shipped script
// must also be named by something, or it is dead weight like an unreferenced skill.

{
  const hooksPath = join(PLUGIN, "hooks", "hooks.json");
  const named = new Set();
  const collect = (text, where) => {
    for (const m of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_./-]+)/g)) {
      const target = m[1].replace(/[.,)]+$/, "");
      named.add(target);
      if (!existsSync(join(PLUGIN, target))) fail("scripts", `${where} names ${target}, which does not exist`);
    }
  };
  if (existsSync(hooksPath)) {
    const hooks = readJson(hooksPath, "scripts");
    if (hooks && typeof hooks.hooks !== "object") fail("scripts", "hooks/hooks.json has no \"hooks\" object");
    if (hooks) collect(readFileSync(hooksPath, "utf8"), "hooks/hooks.json");
  }
  for (const [p, text] of pluginMarkdown) collect(text, rel(p));

  const scriptsDir = join(PLUGIN, "scripts");
  // Scripts load their siblings with Join-Path $PSScriptRoot '<file>', and plugin files with
  // Join-Path (Split-Path -Parent $PSScriptRoot) '<path>'. The hook fails open, so a missing
  // module would silently switch the guard off — exactly what this check exists to catch.
  if (existsSync(scriptsDir)) {
    for (const f of readdirSync(scriptsDir)) {
      const text = readFileSync(join(scriptsDir, f), "utf8");
      for (const m of text.matchAll(/Join-Path\s+\$PSScriptRoot\s+'([^']+)'/g)) {
        named.add(`scripts/${m[1]}`);
        if (!existsSync(join(scriptsDir, m[1]))) fail("scripts", `scripts/${f} loads ${m[1]}, which does not exist`);
      }
      for (const m of text.matchAll(/Join-Path\s+\(Split-Path\s+-Parent\s+\$PSScriptRoot\)\s+'([^']+)'/g)) {
        named.add(m[1]);
        if (!existsSync(join(PLUGIN, m[1]))) fail("scripts", `scripts/${f} loads ${m[1]}, which does not exist`);
      }
    }
  }
  if (existsSync(scriptsDir)) {
    const scriptText = readdirSync(scriptsDir).map((f) => readFileSync(join(scriptsDir, f), "utf8")).join("\n");
    for (const f of readdirSync(scriptsDir)) {
      const reached = named.has(`scripts/${f}`) || scriptText.includes(f.replace(/\.ps1$/, ""));
      if (!reached) fail("scripts", `scripts/${f} is named by no hook, skill or other script`);
    }
  }
}

// ------------------------------------------------- 12. secret rules agree
//
// The write guard and the built-in fallback use the rules in AlrigSecurity.psm1; gitleaks uses
// config/gitleaks-al.toml. A rule added to one and not the other means the guard blocks what
// the scan never reports, or the reverse. The rules below are the module's stand-ins for
// gitleaks' own defaults (useDefault = true), so they deliberately have no entry in the TOML.
// Adding to this list is a deliberate act.

{
  const COVERED_BY_GITLEAKS_DEFAULTS = new Set([
    "private-key", "aws-access-key", "github-token", "slack-token", "stripe-key",
    "google-api-key", "sendgrid-key", "entra-client-secret", "jwt", "azure-storage-key",
    "sas-signature", "auth-header-literal",
  ]);
  const psm1Path = join(PLUGIN, "scripts", "AlrigSecurity.psm1");
  const tomlPath = join(PLUGIN, "config", "gitleaks-al.toml");
  if (existsSync(psm1Path) && existsSync(tomlPath)) {
    const moduleIds = new Set([...readFileSync(psm1Path, "utf8").matchAll(/@\{\s*Id\s*=\s*'([a-z0-9-]+)'/g)].map((m) => m[1]));
    const tomlIds = new Set([...readFileSync(tomlPath, "utf8").matchAll(/^id\s*=\s*"([a-z0-9-]+)"/gm)].map((m) => m[1]));
    if (moduleIds.size === 0) fail("secret-rules", "found no rule Ids in AlrigSecurity.psm1 — has the rule table's shape changed?");
    for (const id of moduleIds)
      if (!tomlIds.has(id) && !COVERED_BY_GITLEAKS_DEFAULTS.has(id))
        fail("secret-rules", `AlrigSecurity.psm1 has rule ${id}, which gitleaks-al.toml lacks — the guard blocks what the scan never reports`);
    for (const id of tomlIds)
      if (!moduleIds.has(id))
        fail("secret-rules", `gitleaks-al.toml has rule ${id}, which AlrigSecurity.psm1 lacks — the scan reports what the guard lets through`);
    for (const id of COVERED_BY_GITLEAKS_DEFAULTS)
      if (!moduleIds.has(id)) fail("secret-rules", `${id} is listed as covered by gitleaks' defaults but is not a module rule — remove it from the list`);
  }
}

// ------------------------------------------------- placeholders (reported, not failed)

let placeholders = 0;
for (const file of textFiles) {
  if (rel(file) === "tests/lint.mjs") continue; // this script names the placeholder to find it
  const hits = readFileSync(file, "utf8").match(/<owner>/g);
  if (hits) {
    placeholders += hits.length;
    notes.push(`${rel(file)}: ${hits.length} x <owner>`);
  }
}

// ------------------------------------------------- report

if (notes.length) {
  console.log(`TODO  <owner> placeholder in ${notes.length} file(s), ${placeholders} occurrence(s):`);
  for (const n of notes) console.log(`        ${n}`);
  console.log("      Fill these in before the first push.\n");
}

if (failures.length === 0) {
  console.log("lint: PASS");
  process.exit(0);
}

console.log(`lint: FAIL — ${failures.length} problem(s)\n`);
for (const f of failures) console.log(`  ${f}`);
process.exit(1);
