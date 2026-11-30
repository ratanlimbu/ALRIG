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
import { loadProfile, openWorkspace } from "./lib/profile.mjs";
import {
  isGitRepo, isShallow, revParse, defaultBranch, mergeBase, addWorktree, removeWorktree, renamesSince, changedLines,
} from "./lib/git.mjs";
import { classify, classifyAudit } from "./lib/classify.mjs";
import { assignFingerprints } from "./lib/fingerprint.mjs";
import { toJson, toSarif, exitCode } from "./lib/output.mjs";
import { PART_IDS } from "./lib/part-ids.mjs";
import { toPosix } from "./lib/glob.mjs";
import { checkFreshness } from "./freshness.mjs";
import { runInvariants } from "./invariants.mjs";
import { runSecretScan } from "./secret-scan.mjs";

/** @typedef {import("./lib/output.mjs").Result} Result */
/** @typedef {import("./lib/profile.mjs").Workspace} Workspace */

/** Profile keys taken from the base profile in a diff (section 17). */
export const RULE_KEYS = ["invariants", "forbidden", "accepted", "ci", "secrets"];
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

function pathKey(p) {
  let r;
  try { r = realpathSync.native(p); } catch { r = resolve(p); }
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
}

/**
 * Freshness, invariants and the secret scan over `ws`, with `rules` applied over its profile so
 * the same rules govern every consumer. `opts.checks` narrows the run (section 17): invariants
 * then run only with `opts.invariants`, and each named check that v0.1 lacks gives one
 * location-less UNVERIFIED per part id.
 * @param {Workspace} ws
 * @param {object} rules the RULE_KEYS values to apply
 * @param {{ invariants?: boolean, checks?: string[]|null }} [opts]
 * @returns {Result[]} with fingerprints assigned
 */
export function collect(ws, rules, opts = {}) {
  const eff = { ...ws, profile: { ...ws.profile, ...rules } };
  const checks = opts.checks ?? null;
  const results = [...checkFreshness(eff).results];
  if (checks === null || opts.invariants === true) {
    results.push(...runInvariants(eff, { invariants: eff.profile.invariants, forbidden: eff.profile.forbidden }));
  }
  results.push(...runSecretScan(eff));
  for (const check of checks ?? []) {
    for (const id of PART_IDS.filter((p) => p.startsWith(`${check}.`))) {
      results.push(locationless(id, "UNVERIFIED", `${check} arrives in WEBRIG v0.2.`));
    }
  }
  return assignFingerprints(results);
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

/** @typedef {{ cause: string, fix: string }} NoBase why a repo has no base, and what to do */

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
  ({ cause: `The base ${sha.slice(0, 12)} of ${label.charAt(0).toLowerCase()}${label.slice(1)} cannot be checked out`, fix: "check the repository and the free disk space" });
/** A sibling without a base: compared with nothing, so its findings all count as new. */
const siblingReason = (b) => `${b.cause}, so all its findings count as new; ${b.fix}.`;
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

  const profileRepo = natural.repos.find((r) => pathKey(r.root) === pathKey(natural.profileRepoRoot)) ?? null;
  const profileRepoId = profileRepo?.id ?? null;
  /** The node_modules of a repo as checked out, linked beside each worktree of it. */
  const modulesOf = (id) => join(natural.repos.find((r) => r.id === id).root, "node_modules");

  // --ref: check the repo out at the paired ref and use that worktree as its head.
  const headRoots = { ...pairs.repo };
  for (const [id, ref] of Object.entries(pairs.ref)) {
    if (id === profileRepoId) {
      throw new RunnerError(`--ref cannot name the profile's own repo ${id}; check out that branch instead and run again.`);
    }
    const repo = natural.repos.find((r) => r.id === id);
    if (!repo.exists) throw new RunnerError(`Repo ${id} was not found at ${repo.root}, so --ref ${id}=${ref} cannot be checked out; pass --repo ${id}=<path>.`);
    const sha = revParse(repo.root, ref);
    if (!sha) throw new RunnerError(`Ref ${ref} was not found in repo ${id}; fetch it or correct --ref ${id}=${ref}.`);
    headRoots[id] = temp.add(repo.root, sha, modulesOf(id));
  }
  const headWs = openWorkspace(profilePath, head.profile, { repoOverrides: headRoots });

  const profileRel = toPosix(profileRepo
    ? `${profileRepo.id}/${relative(natural.profileRepoRoot, profilePath)}`
    : relative(natural.workspaceRoot, profilePath));

  const finish = (mode, bases, results, rules, mustFail = false) => {
    const ci = isObj(rules.ci) ? rules.ci : {};
    const format = values.format ?? ci.format ?? "sarif";
    if (!["json", "sarif"].includes(format)) {
      throw new RunnerError(`ci.format in the profile is ${JSON.stringify(format)}; set it to json or sarif, or pass --format.`);
    }
    const text = format === "json"
      ? toJson({ mode, bases, results })
      : toSarif({ results, profileRel, accepted: acceptedList(rules) });
    writeReport(text, values.out);
    const code = exitCode(results, { failOn: ci.failOn ?? "new", failOnUnverified: ci.failOnUnverified === true }, mode);
    return mustFail ? Math.max(code, 1) : code;
  };

  if (values.mode === "audit") {
    const rules = rulesOf(head.profile);
    return finish("audit", {}, classifyAudit(collect(headWs, rules, narrow), acceptedSet(rules)), rules);
  }

  // Diff: the base of each existing repo, materialised as a detached worktree.
  const bases = {};
  const baseRoots = {};
  /** @type {Map<string, NoBase>} */
  const noBase = new Map();
  for (const repo of headWs.repos) {
    if (!repo.exists) continue;
    const b = resolveBase(`Repo ${repo.id}`, repo.root, pairs.base[repo.id], repo.id);
    if (b.sha) bases[repo.id] = b.sha;
    else noBase.set(repo.id, b.noBase);
  }
  for (const [id, sha] of Object.entries(bases)) {
    try {
      baseRoots[id] = temp.add(headWs.repos.find((r) => r.id === id).root, sha, modulesOf(id));
    } catch {
      delete bases[id];
      noBase.set(id, worktreeFailed(`Repo ${id}`, sha));
    }
  }

  // The base profile, read from the profile repo's base tree at the same relative path. Without
  // that tree the base rules are unknown: the run reports it and fails (it cannot be accepted).
  let baseProfileRoot = null;
  /** @type {NoBase|null} */
  let profileNoBase = null;
  if (profileRepo) {
    baseProfileRoot = baseRoots[profileRepo.id] ?? null;
    if (!baseProfileRoot) profileNoBase = noBase.get(profileRepo.id) ?? null;
  } else {
    const label = "The profile's repository";
    const b = resolveBase(label, natural.profileRepoRoot, undefined);
    if (!b.sha) profileNoBase = b.noBase;
    else {
      try { baseProfileRoot = temp.add(natural.profileRepoRoot, b.sha); } catch { profileNoBase = worktreeFailed(label, b.sha); }
    }
  }
  const baseProfilePath = baseProfileRoot ? join(baseProfileRoot, relative(natural.profileRepoRoot, profilePath)) : null;
  let rules = rulesOf(head.profile);
  const changedResults = [];
  const noBaseResults = [...noBase].map(([id, b]) =>
    locationless("runner.no-base", "UNVERIFIED", id === profileRepoId ? profileReason(b) : siblingReason(b), id));
  if (profileNoBase && !profileRepo) {
    noBaseResults.push(locationless("runner.no-base", "UNVERIFIED", profileReason(profileNoBase), null));
  }
  if (baseProfilePath && existsSync(baseProfilePath)) {
    const base = loadProfile(baseProfilePath);
    if (base.error) {
      changedResults.push(locationless("profile.changed", "FAIL",
        "The base profile cannot be parsed, so this run judges the change by the head profile's rules; merge the fix with a reviewer's override.",
        profileRepoId));
    } else {
      rules = rulesOf(base.profile);
      const keys = RULE_KEYS.filter((k) => JSON.stringify(base.profile[k]) !== JSON.stringify(head.profile[k]));
      if (keys.length) {
        changedResults.push(locationless("profile.changed", "FAIL",
          `The profile changes ${keys.join(", ")}, so this run judges the change by the base profile's values; merge it with a reviewer's override, ideally in a pull request of its own.`,
          profileRepoId));
      }
    }
  }

  const headResults = [...noBaseResults, ...changedResults, ...collect(headWs, rules, narrow)];
  let baseResults = [];
  if (Object.keys(baseRoots).length) {
    const opened = openWorkspace(profilePath, head.profile, { repoOverrides: { ...pairs.repo, ...baseRoots } });
    const baseWs = {
      ...opened,
      profilePath: baseProfilePath ?? opened.profilePath,
      profileRepoRoot: baseProfileRoot ?? opened.profileRepoRoot,
      // A repo without a base is not compared: its findings all count as new.
      repos: opened.repos.map((r) => (baseRoots[r.id] ? r : { ...r, exists: false })),
    };
    baseResults = collect(baseWs, rules, narrow);
  }

  const renames = new Map();
  const changed = new Map();
  for (const [id, sha] of Object.entries(bases)) {
    const root = headWs.repos.find((r) => r.id === id).root;
    renames.set(id, renamesSince(root, sha));
    changed.set(id, changedLines(root, sha));
  }
  const results = classify(headResults, baseResults, { renames, changed, acceptedFingerprints: acceptedSet(rules) })
    .map((r) => {
      // Never waived by the accepted list: one changes that list, the other leaves it unchecked.
      if (r.id === "profile.changed") return { ...r, new: true, accepted: false };
      if (r.id === "runner.no-base" && profileNoBase && r.repo === profileRepoId) return { ...r, new: true, accepted: false };
      return noBase.has(r.repo) ? { ...r, new: true } : r;
    });
  return finish("diff", bases, results, rules, profileNoBase !== null);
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

const invoked = process.argv[1] ? pathKey(process.argv[1]) : "";
if (invoked && invoked === pathKey(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
    process.stderr.write("The static runner stopped on an unexpected error; run it again, and report it if it repeats.\n");
    process.exitCode = 2;
  });
}
