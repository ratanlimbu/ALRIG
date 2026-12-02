#!/usr/bin/env node
// Static runner: the CI entry point (DESIGN.md section 17). No dependencies, no network; Node 22+.
//
//   node static-runner.mjs --profile <path> [--mode diff|audit] [--base id=sha]... [--ref id=ref]...
//     [--repo id=path]... [--checks S1,S4] [--invariants] [--format json|sarif] [--out file]
//
// Exit codes: 0 no new FAIL, 1 new FAIL, 2 the runner could not run.
import { parseArgs } from "node:util";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProfile, openWorkspace, pathKey } from "./lib/profile.mjs";
import {
  isGitRepo, isShallow, showPrefix, revParse, defaultBranch, mergeBase, addWorktree, removeWorktree, renamesSince, changedLines, atDefaultTip,
} from "./lib/git.mjs";
import { classify, classifyAudit } from "./lib/classify.mjs";
import { assignFingerprints } from "./lib/fingerprint.mjs";
import { toJson, toSarif, exitCode } from "./lib/output.mjs";
import { toPosix } from "./lib/glob.mjs";
import { scanState } from "./lib/scan-state.mjs";
import { runChecks, runDiffChecks } from "./checks/index.mjs";
import { checkFreshness } from "./freshness.mjs";
import { runInvariants } from "./invariants.mjs";
import { runSecretScan } from "./secret-scan.mjs";

/** @typedef {import("./lib/output.mjs").Result} Result */
/** @typedef {import("./lib/profile.mjs").Workspace} Workspace */

/**
 * Profile keys taken from the base profile in a diff (section 17): the rules, and the repos and
 * workspace root that decide each rule's scope and where secrets.files is anchored.
 */
export const RULE_KEYS = ["invariants", "forbidden", "accepted", "ci", "secrets", "repos", "workspaceRoot"];
const CHECKS = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9"];
const OPTIONS = ["--profile", "--mode", "--base", "--ref", "--repo", "--checks", "--invariants", "--format", "--out"];
const FLAGS = ["--invariants"];

/** A failure that stops the run with exit code 2; its message is printed as is. */
class RunnerError extends Error {}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const rulesOf = (profile) => Object.fromEntries(RULE_KEYS.map((k) => [k, profile[k]]));
const acceptedList = (rules) => (Array.isArray(rules.accepted) ? rules.accepted.filter(isObj) : []);
const acceptedSet = (rules) => new Set(acceptedList(rules).map((a) => a.fingerprint).filter((f) => typeof f === "string"));
const locationless = (id, status, reason, repo = null) => ({ id, status, reason, repo, file: null, line: null, evidence: null });

/** Comparison key of a path's real location. */
function realKey(p) {
  let r;
  try { r = realpathSync.native(p); } catch { r = resolve(p); }
  return pathKey(r);
}

/** JSON text of a value with every object's keys sorted, so key order never reads as a change. */
function canonical(v) {
  const sort = (x) => (Array.isArray(x) ? x.map(sort)
    : isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])])) : x);
  return JSON.stringify(sort(v)) ?? "undefined";
}

/** `ws` with `rules` applied over its profile, so the same rules govern every consumer. */
const effective = (ws, rules) => ({ ...ws, profile: { ...ws.profile, ...rules } });

/**
 * The context the checks run with (checks/index.mjs). `paired` says whether a sibling repo is
 * checked out at a paired branch (the runner passes pairedRepos); every repo counts as paired by default.
 * @param {Workspace} ws with the rules applied
 * @param {(repoId: string) => boolean} [paired]
 */
export const checkContext = (ws, paired = () => true) => ({ ws, st: scanState(ws), paired });

/**
 * Freshness, invariants, the secret scan and the registered check parts over `ws`, with `rules`
 * applied over its profile. `opts.checks` narrows the run (section 17): invariants then run only
 * with `opts.invariants`, and parts of the named checks that are not built yet are listed in
 * `skipped`. Parts the shape excludes are listed in `skipped` too. `opts.ctx`, when given, is the
 * checkContext of `ws` with `rules` applied, so a caller can reuse its scan state; the invariants
 * and the checks share that one scan state. `opts.modules` replaces the registered check modules (tests).
 * `opts.audit` is true in audit mode, where diff-only parts emit nothing.
 * @param {Workspace} ws
 * @param {object} rules the RULE_KEYS values to apply
 * @param {{ invariants?: boolean, checks?: string[]|null, paired?: (repoId: string) => boolean, ctx?: object, modules?: object[], audit?: boolean }} [opts]
 * @returns {{ results: Result[], skipped: { id: string, reason: string }[] }} results with fingerprints assigned
 */
export function collect(ws, rules, opts = {}) {
  const ctx = opts.ctx ?? checkContext(effective(ws, rules), opts.paired);
  const eff = ctx.ws;
  const checks = opts.checks ?? null;
  const results = [...checkFreshness(eff).results];
  if (checks === null || opts.invariants === true) {
    results.push(...runInvariants(eff, { invariants: eff.profile.invariants, forbidden: eff.profile.forbidden }, ctx.st));
  }
  results.push(...runSecretScan(eff));
  const checked = runChecks(ctx, { checks, audit: opts.audit === true, ...(opts.modules ? { modules: opts.modules } : {}) });
  results.push(...checked.results);
  return { results: assignFingerprints(results), skipped: checked.skipped };
}

/**
 * Section 17 pairing, in this order: the profile's own repo is paired; a repo that is not checked
 * out is unpaired (nothing of it was checked); a repo named by --ref is paired; any other repo is
 * paired unless its checkout's HEAD is at its default branch tip. Memoised per repo id.
 * @param {Workspace} ws the head workspace
 * @param {string|null} ownId the profile's own repo id
 * @param {Record<string, string>} refs the --ref pairs
 * @returns {(repoId: string) => boolean}
 */
export function pairedRepos(ws, ownId, refs) {
  const memo = new Map();
  return (id) => {
    if (!memo.has(id)) {
      const repo = ws.repos.find((r) => r.id === id);
      memo.set(id, id === ownId || (repo?.exists === true && (Object.hasOwn(refs, id) || !atDefaultTip(repo.root))));
    }
    return memo.get(id);
  };
}

// ---------------------------------------------------------------- arguments

function parseCli(argv) {
  try {
    return parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        profile: { type: "string" },
        mode: { type: "string", default: "diff" },
        base: { type: "string", multiple: true, default: [] },
        ref: { type: "string", multiple: true, default: [] },
        repo: { type: "string", multiple: true, default: [] },
        checks: { type: "string" },
        invariants: { type: "boolean", default: false },
        format: { type: "string" },
        out: { type: "string" },
      },
    }).values;
  } catch (e) {
    const token = /'([^']+)'/.exec(String(e.message))?.[1] ?? "";
    const option = /^--?[\w-]+/.exec(token)?.[0] ?? token;
    if (e.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" && FLAGS.includes(option)) {
      throw new RunnerError(`Option ${option} does not take a value; remove "=…" and run again.`);
    }
    if (e.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      throw new RunnerError(`Option ${option} needs a value; pass it as ${option} <value>.`);
    }
    if (e.code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL") {
      throw new RunnerError(`Argument ${token} is not expected; give every value after its option, such as --profile <path>.`);
    }
    throw new RunnerError(`Option ${option || "given"} is not known; use ${OPTIONS.join(", ")}.`);
  }
}

function parseChecks(value) {
  if (value === undefined) return null;
  const names = value.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (!names.length) throw new RunnerError("No check is named in --checks; name checks S1 to S9, such as --checks S1,S4.");
  const unknown = names.filter((n) => !CHECKS.includes(n));
  if (unknown.length) {
    const many = unknown.length > 1;
    throw new RunnerError(`Check${many ? "s" : ""} ${unknown.join(", ")} ${many ? "are" : "is"} not known; name checks S1 to S9, such as --checks S1,S4.`);
  }
  return [...new Set(names)];
}

/** `--opt id=value` entries as { id: value }, checked against the profile's repo ids. */
function parsePairs(option, entries, repoIds) {
  const out = {};
  for (const entry of entries) {
    const i = entry.indexOf("=");
    const id = i > 0 ? entry.slice(0, i) : "";
    const value = i > 0 ? entry.slice(i + 1) : "";
    if (!id || !value) throw new RunnerError(`--${option} ${entry} is not in the form repoId=value; write it as --${option} <repoId>=<value>.`);
    if (!repoIds.includes(id)) {
      throw new RunnerError(`--${option} names repo ${id}, which is not in the profile; use one of ${repoIds.join(", ") || "the profiled repos"}.`);
    }
    if (Object.hasOwn(out, id)) throw new RunnerError(`--${option} names repo ${id} twice; pass one value per repo.`);
    out[id] = value;
  }
  return out;
}

// ---------------------------------------------------------------- base resolution

/** @typedef {{ cause: string, fix: string, unjudged?: string }} NoBase why a repo has no base, what to do, and the reason its unjudged findings get when that has its own sentence */

/**
 * The base commit of a repo, or why there is none (section 17: a shallow clone or a missing
 * merge-base leaves the repo with nothing to compare against). `label` names the repo in a
 * sentence; `id` is its repo id when it is profiled (for the --base hint).
 * @returns {{ sha: string } | { sha: null, noBase: NoBase }}
 */
function resolveBase(label, root, explicit, id = null) {
  const none = (cause, fix) => ({ sha: null, noBase: { cause, fix } });
  const pass = id ? ` or pass --base ${id}=<sha>` : "";
  if (!isGitRepo(root)) return none(`${label} is not a git repository`, "check it out with git");
  if (isShallow(root)) return none(`${label} is a shallow clone`, "fetch its full history and tags");
  if (explicit !== undefined) {
    const sha = revParse(root, explicit);
    return sha ? { sha } : none(`Base ${explicit} is not a commit in ${label.charAt(0).toLowerCase()}${label.slice(1)}`, `fetch it${pass}`);
  }
  const branch = defaultBranch(root);
  const sha = branch ? mergeBase(root, branch) : null;
  return sha ? { sha } : none(`${label} has no merge-base with its default branch`, `fetch the default branch${pass}`);
}

const worktreeFailed = (label, sha) =>
  ({ cause: `The base ${sha.slice(0, 12)} of ${label.charAt(0).toLowerCase()}${label.slice(1)} cannot be checked out`, fix: "check the repository and the free disk space",
    unjudged: `${label} could not be checked out at its base, so its findings are UNVERIFIED; run git worktree prune and run again.` });
/** A sibling without a base: compared with nothing, so its failures cannot be judged and are reported UNVERIFIED. */
const siblingReason = (b) => `${b.cause}, so its findings are reported UNVERIFIED instead of FAIL; ${b.fix}.`;
/**
 * The reason of a sibling's FAIL that has no base to be judged against: the sentence a worktree
 * failure or a repo below its top folder gives, else the cause, keeping what was found.
 */
const unjudgedReason = (noBase, reason) => noBase.unjudged ??
  `${noBase.cause}, so this finding is not judged against a base; fetch its full history and run again (the finding: ${String(reason).replace(/[.\s]+$/, "")}).`;
const belowTop = (id) =>
  ({ unjudged: `Repo ${id} is below the top folder of its git repository, so its findings are UNVERIFIED; profile the repository root instead.` });
/** The profile's repo without a base: the base rules are unknown, so the run must fail. */
const profileReason = (b) => `${b.cause}, so the profile rules cannot be checked against a base; ${b.fix} and run again.`;

// ---------------------------------------------------------------- run

function writeReport(text, out) {
  if (out === undefined) {
    process.stdout.write(text + "\n");
    return;
  }
  try {
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(resolve(out), text + "\n");
  } catch {
    throw new RunnerError(`The report cannot be written to ${out}; check that the folder exists and is writable.`);
  }
}

/**
 * Temp state removed by main's finally: the worktrees, the node_modules links beside them and
 * their parent directory. Never throws from cleanup.
 */
function tempState() {
  return {
    dir: null,
    trees: [],
    links: [],
    count: 0,
    /**
     * Checks `root` out at `sha` in a folder of its own. When `modules` (the checked-out repo's
     * node_modules) exists, it is linked into that folder, beside the worktree: module resolution
     * from the worktree walks up and finds it (section 17, the base run reuses the head's
     * node_modules), while git and the file listing, which stay inside the worktree, never see it.
     */
    add(root, sha, modules = null) {
      if (!this.dir) this.dir = mkdtempSync(join(tmpdir(), "webrig-run-"));
      const parent = join(this.dir, String(this.count++));
      mkdirSync(parent);
      const path = addWorktree(root, sha, parent);
      this.trees.push({ root, path });
      if (modules && existsSync(modules)) {
        const link = join(parent, "node_modules");
        try {
          symlinkSync(modules, link, process.platform === "win32" ? "junction" : "dir");
          this.links.push(link);
        } catch { /* no link: the base run resolves imports without the repo's own packages */ }
      }
      return path;
    },
    cleanup() {
      // Links first, removed as links only, so the head's node_modules is never touched.
      let linksGone = true;
      for (const link of this.links) {
        try { unlinkSync(link); } catch { linksGone = false; }
      }
      this.links = [];
      for (const { root, path } of this.trees.reverse()) removeWorktree(root, path);
      this.trees = [];
      if (this.dir && linksGone) {
        try { rmSync(this.dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* left in the temp directory */ }
      }
      this.dir = null;
    },
  };
}

function run(values, temp) {
  if (!values.profile) throw new RunnerError("No profile was given; pass its path with --profile <path>.");
  if (!["diff", "audit"].includes(values.mode)) {
    throw new RunnerError(`Mode ${values.mode} is not known; use --mode diff or --mode audit.`);
  }
  if (values.format !== undefined && !["json", "sarif"].includes(values.format)) {
    throw new RunnerError(`Format ${values.format} is not known; use --format json or --format sarif.`);
  }
  const narrow = { invariants: values.invariants, checks: parseChecks(values.checks) };

  const profilePath = resolve(values.profile);
  const head = loadProfile(profilePath);
  if (head.error) throw new RunnerError(head.error);
  const repoIds = (Array.isArray(head.profile.repos) ? head.profile.repos : []).map((r) => r?.id).filter(Boolean);
  const pairs = {
    base: parsePairs("base", values.base, repoIds),
    ref: parsePairs("ref", values.ref, repoIds),
    repo: parsePairs("repo", values.repo, repoIds),
  };

  const natural = openWorkspace(profilePath, head.profile, { repoOverrides: pairs.repo });
  const fresh = checkFreshness(natural);
  if (fresh.fatal) throw new RunnerError(fresh.fatal);
  if (!isGitRepo(natural.profileRepoRoot)) {
    throw new RunnerError(`The profile's repository ${natural.profileRepoRoot} is not a git repository; run the runner on a git checkout of it.`);
  }
  // The base profile is read at the same path in a base tree checked out from the top folder.
  const prefix = showPrefix(natural.profileRepoRoot);
  if (prefix) {
    throw new RunnerError(`The profile must sit in the top folder of its git repository (found it under ${prefix}); move .claude/webrig.json to the repository root and run again.`);
  }
  const ownRepo = (ws) => ws.repos.find((r) => realKey(r.root) === realKey(ws.profileRepoRoot)) ?? null;
  const headOwn = ownRepo(natural);
  for (const id of Object.keys(pairs.ref)) {
    if (id === headOwn?.id) {
      throw new RunnerError(`--ref cannot name the profile's own repo ${id}; check out that branch instead and run again.`);
    }
  }

  /**
   * --ref: each paired repo checked out at its ref, as a worktree of the repo where `ws` places
   * it, with that checkout's node_modules linked beside it. Returns the head roots for openWorkspace.
   */
  const headRootsOf = (ws) => {
    const roots = { ...pairs.repo };
    for (const [id, ref] of Object.entries(pairs.ref)) {
      const repo = ws.repos.find((r) => r.id === id);
      if (!repo) continue; // not in the governing profile: profile.changed reports the change
      if (!repo.exists) throw new RunnerError(`Repo ${id} was not found at ${repo.root}, so --ref ${id}=${ref} cannot be checked out; pass --repo ${id}=<path>.`);
      const sha = revParse(repo.root, ref);
      if (!sha) throw new RunnerError(`Ref ${ref} was not found in repo ${id}; fetch it or correct --ref ${id}=${ref}.`);
      roots[id] = temp.add(repo.root, sha, join(repo.root, "node_modules"));
    }
    return roots;
  };

  /** SARIF anchors: the profile repo's id, and the profile file relative to that repo (else the workspace root). */
  const sarifAnchors = (ws) => {
    const own = ownRepo(ws);
    return { primaryRepo: own?.id ?? null,
      profileRel: toPosix(relative(own ? ws.profileRepoRoot : ws.runtimeWorkspaceRoot, profilePath)) };
  };

  const finish = (ws, mode, bases, results, skipped, rules, mustFail = false) => {
    const ci = isObj(rules.ci) ? rules.ci : {};
    const format = values.format ?? ci.format ?? "sarif";
    if (!["json", "sarif"].includes(format)) {
      throw new RunnerError(`ci.format in the profile is ${JSON.stringify(format)}; set it to json or sarif, or pass --format.`);
    }
    const text = format === "json"
      ? toJson({ mode, bases, results, skipped })
      : toSarif({ results, ...sarifAnchors(ws), accepted: acceptedList(rules), skipped });
    writeReport(text, values.out);
    const code = exitCode(results, { failOn: ci.failOn ?? "new", failOnUnverified: ci.failOnUnverified === true }, mode);
    return mustFail ? Math.max(code, 1) : code;
  };

  if (values.mode === "audit") {
    const headWs = openWorkspace(profilePath, head.profile, { repoOverrides: headRootsOf(natural) });
    const rules = rulesOf(head.profile);
    const paired = pairedRepos(headWs, ownRepo(headWs)?.id ?? null, pairs.ref);
    const { results, skipped } = collect(headWs, rules, { ...narrow, paired, audit: true });
    return finish(headWs, "audit", {}, classifyAudit(results, acceptedSet(rules)), skipped, rules);
  }

  // Diff: the base of each existing repo, materialised as a detached worktree.
  const bases = {};
  const baseRoots = {};
  /** @type {Map<string, NoBase>} */
  const noBase = new Map();
  /** Repos below the top folder of their git repository: not compared, reported as profile.stale. */
  const notTop = new Map();
  /** Resolves and checks out the base of `repo` once; records why there is none. */
  const prepare = (repo, ownId) => {
    if (!repo.exists || Object.hasOwn(bases, repo.id) || noBase.has(repo.id) || notTop.has(repo.id)) return;
    if (repo.id !== ownId) {
      const below = showPrefix(repo.root);
      if (below) {
        notTop.set(repo.id, `Repo ${repo.id} at ${repo.root} is not the top folder of its git repository (found it under ${below}), so its findings are reported UNVERIFIED instead of FAIL; point its path or --repo ${repo.id} at the repository root.`);
        return;
      }
    }
    const b = resolveBase(`Repo ${repo.id}`, repo.root, pairs.base[repo.id], repo.id);
    if (!b.sha) { noBase.set(repo.id, b.noBase); return; }
    try {
      baseRoots[repo.id] = temp.add(repo.root, b.sha, join(repo.root, "node_modules"));
      bases[repo.id] = b.sha;
    } catch {
      noBase.set(repo.id, worktreeFailed(`Repo ${repo.id}`, b.sha));
    }
  };

  // The base profile, read from the profile repo's base tree at the same relative path. Without
  // that tree the base rules are unknown: the run reports it and fails (it cannot be accepted).
  let baseProfileRoot = null;
  /** @type {NoBase|null} */
  let profileNoBase = null;
  if (headOwn) {
    prepare(headOwn, headOwn.id);
    baseProfileRoot = baseRoots[headOwn.id] ?? null;
    if (!baseProfileRoot) profileNoBase = noBase.get(headOwn.id) ?? null;
  } else {
    const label = "The profile's repository";
    const b = resolveBase(label, natural.profileRepoRoot, undefined);
    if (!b.sha) profileNoBase = b.noBase;
    else {
      try { baseProfileRoot = temp.add(natural.profileRepoRoot, b.sha); } catch { profileNoBase = worktreeFailed(label, b.sha); }
    }
  }
  const baseProfilePath = baseProfileRoot ? join(baseProfileRoot, relative(natural.profileRepoRoot, profilePath)) : null;
  // The governing profile: the base one when it can be read, else the head one.
  let governing = head.profile;
  const changedResults = [];
  if (baseProfilePath && existsSync(baseProfilePath)) {
    const base = loadProfile(baseProfilePath);
    if (base.error) {
      changedResults.push(locationless("profile.changed", "FAIL",
        "The base profile cannot be parsed, so this run judges the change by the head profile's rules; merge the fix with a reviewer's override.",
        headOwn?.id ?? null));
    } else {
      governing = base.profile;
      const keys = RULE_KEYS.filter((k) => canonical(base.profile[k]) !== canonical(head.profile[k]));
      if (keys.length) {
        changedResults.push(locationless("profile.changed", "FAIL",
          `The profile changes ${keys.join(", ")}, so this run judges the change by the base profile's values; merge it with a reviewer's override, ideally in a pull request of its own.`,
          headOwn?.id ?? null));
      }
    }
  }
  const rules = rulesOf(governing);
  // Scopes, repo paths and the secrets anchoring come from the governing profile; --repo and
  // --ref still choose where a repo is checked out.
  const scope = { ...head.profile, repos: governing.repos, workspaceRoot: governing.workspaceRoot };
  const govNatural = openWorkspace(profilePath, scope, { repoOverrides: pairs.repo });
  const govOwn = ownRepo(govNatural);
  const profileRepoId = govOwn?.id ?? null;
  if (headOwn && govOwn && headOwn.id !== govOwn.id) {
    // The head renamed the profile's own repo: its base tree belongs to the governing id.
    for (const m of [bases, baseRoots]) {
      if (Object.hasOwn(m, headOwn.id)) { m[govOwn.id] = m[headOwn.id]; delete m[headOwn.id]; }
    }
    if (noBase.has(headOwn.id)) { noBase.set(govOwn.id, noBase.get(headOwn.id)); noBase.delete(headOwn.id); }
  }
  const headWs = openWorkspace(profilePath, scope, { repoOverrides: headRootsOf(govNatural) });
  for (const repo of headWs.repos) prepare(repo, profileRepoId);
  const inHead = (id) => headWs.repos.some((r) => r.id === id);

  const noBaseResults = [...noBase].filter(([id]) => inHead(id)).map(([id, b]) =>
    locationless("runner.no-base", "UNVERIFIED", id === profileRepoId ? profileReason(b) : siblingReason(b), id));
  if (profileNoBase && !headOwn) {
    noBaseResults.push(locationless("runner.no-base", "UNVERIFIED", profileReason(profileNoBase), null));
  }
  const notTopResults = [...notTop].map(([id, reason]) => locationless("profile.stale", "UNVERIFIED", reason, id));

  // One scan state per tree, shared by the head (or base) run and the diff-only parts. The base
  // run takes the head's pairing, so a finding keeps its status across the two runs.
  const paired = pairedRepos(headWs, profileRepoId, pairs.ref);
  const headCtx = checkContext(effective(headWs, rules), paired);
  const collected = collect(headWs, rules, { ...narrow, ctx: headCtx });
  const headResults = [...noBaseResults, ...notTopResults, ...changedResults, ...collected.results];
  const compared = Object.keys(baseRoots).filter(inHead);
  const renames = new Map();
  const changed = new Map();
  for (const id of compared) {
    const root = headWs.repos.find((r) => r.id === id).root;
    renames.set(id, renamesSince(root, bases[id]));
    changed.set(id, changedLines(root, bases[id]));
  }
  let baseResults = [];
  if (compared.length) {
    const opened = openWorkspace(profilePath, scope, { repoOverrides: { ...pairs.repo, ...baseRoots } });
    const baseWs = {
      ...opened,
      profilePath: baseProfilePath ?? opened.profilePath,
      profileRepoRoot: baseProfileRoot ?? opened.profileRepoRoot,
      // A repo without a base is not compared: its findings all count as new.
      repos: opened.repos.map((r) => (compared.includes(r.id) ? r : { ...r, exists: false })),
    };
    const baseCtx = checkContext(effective(baseWs, rules), paired);
    baseResults = collect(baseWs, rules, { ...narrow, ctx: baseCtx }).results;
    // Diff-only parts compare the head with the base; their findings join the head results only.
    const diffOnly = runDiffChecks(headCtx, baseCtx, { changed, renames }, { checks: narrow.checks });
    headResults.push(...assignFingerprints(diffOnly.results));
  }

  const results = classify(headResults, baseResults, { renames, changed, acceptedFingerprints: acceptedSet(rules) })
    .map((r) => {
      // Never waived by the accepted list: one changes that list, the other leaves it unchecked.
      if (r.id === "profile.changed") return { ...r, new: true, accepted: false };
      if (r.id === "runner.no-base" && profileNoBase && r.repo === profileRepoId) return { ...r, new: true, accepted: false };
      if (!noBase.has(r.repo) && !notTop.has(r.repo)) return r;
      // A sibling compared with nothing: its failures cannot be called new, so they are not
      // FAILs. The profile's own repo keeps its FAILs, and the run fails anyway (profileNoBase).
      if (r.status === "FAIL" && r.repo !== profileRepoId) {
        const why = noBase.has(r.repo) ? noBase.get(r.repo) : belowTop(r.repo);
        return { ...r, status: "UNVERIFIED", reason: unjudgedReason(why, r.reason), new: true };
      }
      return { ...r, new: true };
    });
  const shownBases = Object.fromEntries(compared.map((id) => [id, bases[id]]));
  return finish(headWs, "diff", shownBases, results, collected.skipped, rules, profileNoBase !== null);
}

/**
 * Runs the static runner and returns its exit code. Worktrees and the temp directory are
 * removed before it returns, on every path.
 * @param {string[]} argv arguments after the script name
 * @returns {Promise<number>}
 */
export async function main(argv) {
  const temp = tempState();
  try {
    return run(parseCli(argv), temp);
  } catch (e) {
    if (e instanceof RunnerError) {
      process.stderr.write(e.message + "\n");
    } else {
      process.stderr.write(`The static runner stopped on an unexpected error (${String(e?.message ?? e).split("\n")[0]}); run it again, and report it if it repeats.\n`);
    }
    return 2;
  } finally {
    temp.cleanup();
  }
}

const invoked = process.argv[1] ? realKey(process.argv[1]) : "";
if (invoked && invoked === realKey(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write("The static runner stopped on an unexpected error; run it again, and report it if it repeats.\n");
    process.exitCode = 2;
  });
}
