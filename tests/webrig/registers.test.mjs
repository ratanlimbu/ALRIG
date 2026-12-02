import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { PLUGIN, materialise, runNode, tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { entriesFromText, adrEntry, normaliseStatus, extractRegisters } from "../../plugins/webrig/scripts/lib/registers.mjs";

const REGISTERS_CLI = join(PLUGIN, "scripts", "registers.mjs");
const PATTERNS = { decisions: /^D\d+$/, risks: /^R\d+$/ };

test("a Markdown heading is an entry and a Status line under it gives the status", () => {
  const { entries, skipped } = entriesFromText("# Fabrikam\n\n## D3 Use Redis\n\nStatus: Approved\n", { html: false, patterns: PATTERNS });
  assert.equal(skipped, 0);
  assert.deepEqual(entries, [{ register: "decisions", id: "D3", title: "Use Redis", status: "accepted", statusText: "Approved", line: 3 }]);
});

test("a Markdown table row is an entry: id, title, status cell", () => {
  const text = "| Id | Risk | Status |\n|---|---|---|\n| R2 | Token replay | Mitigated |\n";
  const { entries } = entriesFromText(text, { html: false, patterns: PATTERNS });
  assert.deepEqual(entries, [{ register: "risks", id: "R2", title: "Token replay", status: "closed", statusText: "Mitigated", line: 3 }]);
});

test("a heading inside a code fence is not an entry, and entries keep document order", () => {
  const text = "```\n## D1 Hidden\n```\n| R1 | First | open |\n## D2 Second\n";
  const { entries } = entriesFromText(text, { html: false, patterns: PATTERNS });
  assert.deepEqual(entries.map((e) => [e.id, e.line]), [["R1", 4], ["D2", 5]]);
});

test("an id must be the whole first token", () => {
  const { entries } = entriesFromText("## D3x Not an id\n## D4: Colon\n", { html: false, patterns: PATTERNS });
  assert.deepEqual(entries.map((e) => [e.id, e.title]), [["D4", "Colon"]]);
});

test("HTML rows inside details are read, entities decoded, rejected kept as text only", () => {
  const html = "<details><table><tr><td>D7</td><td>Fish &amp; chips</td><td>Rejected</td></tr></table></details>";
  const { entries, skipped } = entriesFromText(html, { html: true, patterns: PATTERNS });
  assert.equal(skipped, 0);
  assert.deepEqual(entries, [{ register: "decisions", id: "D7", title: "Fish & chips", status: null, statusText: "Rejected", line: 1 }]);
});

test("an HTML row with no cells is counted as skipped", () => {
  const html = "<table><tr></tr><tr><td>R1</td><td>Replay</td><td>Open</td></tr><tr>\n</tr></table>";
  const { entries, skipped } = entriesFromText(html, { html: true, patterns: PATTERNS });
  assert.equal(skipped, 2);
  assert.deepEqual(entries.map((e) => [e.id, e.status]), [["R1", "open"]]);
});

test("an HTML heading is an entry with a Status line below it", () => {
  const html = "<h2>D5 <b>Queue</b> &#39;jobs&#39;</h2>\n<p>Status: Draft</p>\n<h2>Other</h2>";
  const { entries } = entriesFromText(html, { html: true, patterns: PATTERNS });
  assert.deepEqual(entries, [{ register: "decisions", id: "D5", title: "Queue 'jobs'", status: "proposed", statusText: "Draft", line: 1 }]);
});

test("normaliseStatus follows the synonym table", () => {
  const table = {
    accepted: ["accepted", "Approved", "agreed", "decided", "adopted"],
    proposed: ["proposed", "draft", "Under review", "pending"],
    superseded: ["superseded", "deprecated", "replaced", "retired"],
    open: ["open", "active", "identified"],
    closed: ["closed", "mitigated", "resolved", "done"],
  };
  for (const [status, words] of Object.entries(table)) for (const w of words) assert.equal(normaliseStatus(w), status, w);
  assert.equal(normaliseStatus("Rejected"), null);
  assert.equal(normaliseStatus("whatever"), null);
  assert.equal(normaliseStatus(""), null);
});

test("an ADR file is one entry: id from the file name, title from the heading, status from Status", () => {
  const text = "# Record architecture decisions\n\nStatus: Accepted";
  const name = "0001-record-architecture.md";
  assert.deepEqual(adrEntry(name, text, /^ADR-\d+$/),
    { register: "decisions", id: "ADR-0001", title: "Record architecture decisions", status: "accepted", statusText: "Accepted", line: 1 });
  assert.equal(adrEntry(name, text, /^\d+$/).id, "0001");
  assert.equal(adrEntry(name, text, /^D\d+$/), null);
  assert.deepEqual(adrEntry(name, text, null),
    { register: "decisions", id: "ADR-0001", title: "Record architecture decisions", status: "accepted", statusText: "Accepted", line: 1 });
});

test("an ADR status under a Status heading is read", () => {
  const e = adrEntry("0002-x.md", "# Use Fabrikam queue\n\n## Status\n\nSuperseded by 0005\n", /^ADR-\d+$/);
  assert.equal(e.status, "superseded");
});

function workspace(t, files, architecture, extra = {}) {
  const root = tempDir("wr-reg-", t);
  initRepo(join(root, "api"), files);
  const profile = { schemaVersion: 1, workspaceRoot: "..", repos: [{ id: "api", path: "../api", tiers: ["api"] }],
    invariants: [], forbidden: [], planned: [], secrets: { files: [] }, architecture, ...extra };
  return openWorkspace(join(root, "api", ".claude", "webrig.json"), profile);
}

test("extractRegisters reads sources and the ADR folder, counting an ADR that fits no pattern", (t) => {
  const ws = workspace(t, {
    "docs/arch.md": "## D1 Cache\n| R1 | Replay | open |\n| P1 | Timeout value | open |\n| 0.4 | Pilot | |\n",
    "docs/adr/0001-first.md": "# First\n\nStatus: Accepted",
    "docs/adr/notes.md": "# Not numbered",
  }, {
    sources: [{ path: "api:docs/arch.md", describes: null }],
    adrDir: "api:docs/adr",
    registers: { decisions: "^(D|ADR-)\\d+$", risks: "^R\\d+$", provisional: "^P\\d+$", phaseItems: "^\\d+\\.\\d+$" },
  });
  const { registers, skipped } = extractRegisters(ws, scanState(ws));
  assert.deepEqual(registers.decisions.map((e) => e.id), ["D1", "ADR-0001"]);
  assert.deepEqual(registers.risks.map((e) => e.id), ["R1"]);
  assert.deepEqual(registers.provisional.map((e) => e.id), ["P1"]);
  assert.deepEqual(registers.phaseItems.map((e) => e.id), ["0.4"]);
  assert.deepEqual(skipped, { "api:docs/adr/notes.md": 1 });
});

test("extractRegisters never reads a secret file", (t) => {
  const ws = workspace(t, { "docs/hidden.md": "## D1 Hidden\n" },
    { sources: [{ path: "api:docs/hidden.md" }], registers: { decisions: "^D\\d+$" } },
    { secrets: { files: ["api/docs/hidden.md"] } });
  assert.deepEqual(extractRegisters(ws, scanState(ws)).registers.decisions, []);
});

test("the CLI prints the platform fixture's decisions D1-D3 and risks R1-R3", (t) => {
  const root = materialise("platform", t);
  const profilePath = join(root, "contoso-api", ".claude", "webrig.json");
  mkdirSync(join(root, "contoso-api", ".claude"), { recursive: true });
  writeFileSync(profilePath, JSON.stringify({
    schemaVersion: 1, workspaceRoot: "..",
    repos: [{ id: "api", path: ".", tiers: ["api"] }],
    architecture: {
      sources: [{ path: "api:docs/architecture/architecture.md", describes: null }],
      registers: { decisions: "^D\\d+$", risks: "^R\\d+$" },
    },
  }));
  const r = runNode(REGISTERS_CLI, ["--profile", profilePath]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(r.stdout, JSON.stringify(out, null, 2) + "\n");
  assert.deepEqual(out.registers.decisions.map((e) => [e.id, e.status]), [["D1", "accepted"], ["D2", "accepted"], ["D3", "proposed"]]);
  assert.deepEqual(out.registers.risks.map((e) => [e.id, e.status]), [["R1", "open"], ["R2", "open"], ["R3", "accepted"]]);
  assert.equal(out.registers.risks[0].title, "A token is replayed after the user leaves");
  assert.deepEqual(out.skipped, {});
});

test("the CLI exits 2 with the profile error for an unreadable profile", (t) => {
  const missing = join(tempDir("wr-reg-", t), "webrig.json");
  const r = runNode(REGISTERS_CLI, ["--profile", missing]);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, "");
  assert.equal(r.stderr, `No profile was found at ${missing}; check the path or run /webrig:scan to create one.\n`);
});

test("extractRegisters enters ADR files as ADR-NNNN when no decisions pattern is set", (t) => {
  const ws = workspace(t, { "docs/adr/0003-queue.md": "# Use a queue\n\nStatus: Proposed" }, { adrDir: "api:docs/adr", registers: {} });
  const { registers, skipped } = extractRegisters(ws, scanState(ws));
  assert.deepEqual(registers.decisions.map((e) => [e.id, e.title, e.status]), [["ADR-0003", "Use a queue", "proposed"]]);
  assert.deepEqual(skipped, {});
});

test("an ADR file that is also an architecture source keeps its decision, once, with its source", (t) => {
  const files = { "docs/adr/0001-first.md": "# First\n\nStatus: Accepted" };
  const arch = { sources: [{ path: "api:docs/adr/0001-first.md", describes: null }], adrDir: "api:docs/adr", registers: {} };
  const ws = workspace(t, files, arch);
  const { registers, skipped } = extractRegisters(ws, scanState(ws));
  assert.deepEqual(registers.decisions, [{ register: "decisions", id: "ADR-0001", title: "First", status: "accepted", statusText: "Accepted",
    source: "api:docs/adr/0001-first.md", line: 1 }]);
  assert.deepEqual(skipped, {});
  // The same entry from both passes (a heading id that fits the pattern) is listed once.
  const both = workspace(t, { "docs/adr/0001-first.md": "# ADR-0001 First\n\nStatus: Accepted" },
    { ...arch, registers: { decisions: "^ADR-\\d+$" } });
  assert.deepEqual(extractRegisters(both, scanState(both)).registers.decisions.map((e) => [e.id, e.source, e.line]),
    [["ADR-0001", "api:docs/adr/0001-first.md", 1]]);
});

test("every register entry names its source as repoId:path", (t) => {
  const ws = workspace(t, { "docs/arch.md": "## D1 Cache\n| R1 | Replay | open |\n", "docs/adr/0002-second.md": "# Second\n" },
    { sources: [{ path: "api:docs/arch.md", describes: null }], adrDir: "api:docs/adr", registers: { decisions: "^(D|ADR-)\\d+$", risks: "^R\\d+$" } });
  const { registers } = extractRegisters(ws, scanState(ws));
  assert.deepEqual([...registers.decisions, ...registers.risks].map((e) => [e.id, e.source, e.line]),
    [["D1", "api:docs/arch.md", 1], ["ADR-0002", "api:docs/adr/0002-second.md", 1], ["R1", "api:docs/arch.md", 2]]);
});
