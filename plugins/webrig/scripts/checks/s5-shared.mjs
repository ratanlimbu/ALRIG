// S5 shared state: the backend stays behind the interface, and the contract tests pass
// (DESIGN.md 6.3 S5). Node 22+, no dependencies. Check module of checks/index.mjs. The other S5
// parts are judged; the registry gives them their placeholders.
//
// The backend names come from sharedState.backends (a list, or one name); each name maps to client
// packages through BACKEND_PACKAGES. run(ctx) gives:
// - S5.interface, over the source files of the `api` and `worker` tiers: a FAIL at each import (from
//   the import graph, so `import type` counts too) of a package of a listed backend, from a file outside
//   the directory of sharedState.interface. The directory is the interface file's directory (or the
//   folder the ref names, or the literal folder part of a glob), compared in the interface's repo; a
//   file in any other repo is outside. `memory` maps to no package. An unknown backend name gives an
//   UNVERIFIED (needs spec) naming it and the known ones are still checked; no sharedState.interface
//   or no backends gives one UNVERIFIED (needs spec).
//   An interface directory at the repo root (a root-level file, or a ref whose first segment is a
//   wildcard) gives one UNVERIFIED (needs spec) naming sharedState.interface; files of that repo are
//   not judged, and other repos still are.
// - S5.contract-tests: runs commands.<repoId>.test + " " + the ref's path, as written, once, in the
//   repo of sharedState.contractTests, through runProjectCommand. Exit 0 is a PASS; else a FAIL at the
//   ref (file the ref's path, no line), "Contract tests failed: <the command's reason, redacted and
//   clipped>; fix the failing tests and run again." No contractTests or
//   no test command gives an UNVERIFIED (needs spec) naming the key.
// Each part gives one location-less PASS when it examined something and found nothing else.
import { redact } from "../lib/secrets.mjs";
import { runProjectCommand } from "../lib/command.mjs";
import { pathKey } from "../lib/profile.mjs";
import { lineText } from "./s1-routes.mjs";
import { reader, result, needsSpec, profileRef, eachFile } from "./common.mjs";

const INTERFACE = "S5.interface";
const CONTRACT = "S5.contract-tests";

/** Client packages of each backend name (the design spec, D section 4). */
export const BACKEND_PACKAGES = {
  redis: ["redis", "ioredis", "@redis/client"],
  cosmos: ["@azure/cosmos"],
  "table-storage": ["@azure/data-tables"],
  postgres: ["pg", "postgres"],
  sql: ["mssql", "tedious"],
  mongodb: ["mongodb"],
  memory: [],
};

export const CHECK = { id: "S5", parts: [
  { id: INTERFACE, tiers: ["api|worker"], diffOnly: false },
  { id: CONTRACT, tiers: ["api|worker"], diffOnly: false },
] };

const isStr = (v) => typeof v === "string" && v !== "";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strList = (v) => (Array.isArray(v) ? v.filter(isStr) : isStr(v) ? [v] : []);

/** The repo-relative directory (POSIX, "" for the repo root) that a resolved interface ref allows. */
function interfaceDir(ref) {
  const g = ref.glob.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (g === "" || g === ".") return "";
  if (/[*?{]/.test(g)) {
    const keep = [];
    for (const seg of g.split("/")) { if (/[*?{]/.test(seg)) break; keep.push(seg); }
    return keep.join("/");
  }
  // A file (named exactly, or without its extension) or a folder.
  const underFolder = ref.files.every((f) => pathKey(f).startsWith(pathKey(g) + "/"));
  if (ref.files.length === 1 && !underFolder) return ref.files[0].split("/").slice(0, -1).join("/");
  return g;
}

const inside = (dir, rel) => dir === "" || pathKey(rel).startsWith(pathKey(dir) + "/");

// ---------------------------------------------------------------- S5.interface

function backendInterface(ctx, read) {
  const st = ctx.st;
  const shared = isObj(ctx.ws.profile?.sharedState) ? ctx.ws.profile.sharedState : {};
  if (!isStr(shared.interface)) {
    return [needsSpec(INTERFACE, "sharedState.interface", "sharedState.interface is not set, so backend imports are not checked against the interface; set it to the shared-state interface module.")];
  }
  const names = strList(shared.backends);
  if (!names.length) {
    return [needsSpec(INTERFACE, "sharedState.backends", "sharedState.backends is not set, so backend imports are not checked; list the backends the interface wraps.")];
  }
  const out = [];
  const iface = profileRef(ctx, INTERFACE, { key: "sharedState.interface", value: shared.interface, so: "backend imports are not checked" }, out);
  if (!iface) return out;
  if (!iface.files.length) {
    return [needsSpec(INTERFACE, "sharedState.interface", `sharedState.interface ${shared.interface} names no file, so backend imports are not checked; correct the path.`)];
  }
  const dir = interfaceDir({ glob: st.refFiles(shared.interface).glob, files: iface.files });
  // At the repo root, every file of the interface's repo would count as inside: that repo is not judged.
  if (dir === "") {
    out.push(needsSpec(INTERFACE, "sharedState.interface", `sharedState.interface ${shared.interface} resolves to the repo root, so imports inside the interface cannot be told from imports outside it; point it at the interface's own folder or file, below the repo root.`));
  }

  const forbidden = new Map();   // package -> backend name
  for (const name of names) {
    if (!Object.hasOwn(BACKEND_PACKAGES, name)) {
      out.push(needsSpec(INTERFACE, "sharedState.backends", `sharedState.backends names ${name}, which is not a known backend, so its imports are not checked; use redis, cosmos, table-storage, postgres, sql, mongodb or memory.`));
      continue;
    }
    for (const pkg of BACKEND_PACKAGES[name]) forbidden.set(pkg, name);
  }

  const scope = new Map(st.repos.map((r) => [r.id, new Set()]));
  for (const tier of ["api", "worker"]) for (const [id, files] of st.tierFiles(tier)) for (const f of files) scope.get(id).add(f);
  const graph = st.getGraph();
  const findings = [];
  const examined = eachFile(st, read, scope, INTERFACE, "backend imports", findings, (info) => {
    if (info.repo.id === iface.repo.id && inside(dir, info.rel)) return;
    for (const e of graph.get(info.abs) ?? []) {
      if (e.target.kind !== "package" || !forbidden.has(e.target.name)) continue;
      findings.push(result(INTERFACE, "FAIL", `Shared-state backend ${e.target.name} is imported outside the shared-state interface; use the interface instead.`,
        { repo: info.repo.id, file: info.rel, line: e.line, evidence: lineText(info.lines, e.line), match: redact(e.target.name) }));
    }
  }, { partial: false }); // Imports come from the graph: Shapes are never needed here.
  out.push(...findings);
  if (!out.length && examined) out.push(result(INTERFACE, "PASS", "No shared-state backend is imported outside the interface.", { match: "no backend import outside the interface" }));
  return out;
}

// ---------------------------------------------------------------- S5.contract-tests

function contractTests(ctx) {
  const shared = isObj(ctx.ws.profile?.sharedState) ? ctx.ws.profile.sharedState : {};
  if (!isStr(shared.contractTests)) {
    return [needsSpec(CONTRACT, "sharedState.contractTests", "sharedState.contractTests is not set, so the shared-state contract tests are not run; set it to the contract test file.")];
  }
  const out = [];
  const ref = profileRef(ctx, CONTRACT, { key: "sharedState.contractTests", value: shared.contractTests, so: "the contract tests are not run" }, out);
  if (!ref) return out;
  const key = `commands.${ref.repo.id}.test`;
  const command = ctx.ws.profile?.commands?.[ref.repo.id]?.test;
  if (!isStr(command)) {
    return [needsSpec(CONTRACT, key, `${key} is not set, so the shared-state contract tests are not run; run scan or set the test command of repo ${ref.repo.id}.`)];
  }
  const path = ctx.st.refFiles(shared.contractTests).glob.replace(/\\/g, "/");
  const run = runProjectCommand(ref.repo, `${command} ${path}`);
  const at = { repo: ref.repo.id, file: path, line: null, match: redact(shared.contractTests) };
  if (run.ok) return [result(CONTRACT, "PASS", "The shared-state contract tests pass.", { match: at.match })];
  // run.reason is the command's last output line, redacted and clipped.
  return [result(CONTRACT, "FAIL", `Contract tests failed: ${run.reason.replace(/\.$/, "")}; fix the failing tests and run again.`, at)];
}

/**
 * S5.interface and S5.contract-tests results.
 * @param {{ ws: object, st: object }} ctx
 */
export function run(ctx) {
  return [...backendInterface(ctx, reader(ctx.st)), ...contractTests(ctx)];
}
