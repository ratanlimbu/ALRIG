// Check registry: which check parts run for the profiled shape and tiers (DESIGN.md 5.2, 6.1, 6.3).
// Node 22+, no dependencies.
//
// A check module (scripts/checks/<name>.mjs) is listed in MODULES and exports:
//
//   export const CHECK = { id: "S1", parts: [ { id: "S1.handlers", tiers: ["contract", "api"], diffOnly: false } ] };
//   export function run(ctx) /* → Result[] */;               // ctx = { ws, st, paired: (repoId) => boolean }
//   export function runDiff(head, base, diff) /* → Result[] */; // optional; head/base are ctx; diff = { changed, renames }
//
// - `parts[].id` is a section 6.3 part id (lib/part-ids.mjs). `tiers` lists the tiers the part
//   reads; each entry must be held, and an entry "api|worker" is held when at least one of them is.
// - `run` reports the parts with `diffOnly: false`; `runDiff` the parts with `diffOnly: true`
//   (they compare head and base, and emit nothing in audit). The registry calls a module only when
//   one of its parts may run, and drops the results of its parts that may not.
// - Result ids are part ids, or the v0.1 fixed ids of lib/part-ids.mjs.
// - Every result carries `match`, the matched text, so its fingerprint stays stable when lines
//   move; the shortened line stays in `evidence`, passed through redact().
// - Read files only through `ctx.st` (the scan state's secret-gated file lists).
// - Treat Shapes as read-only: the scan state, its import graph and the Shapes read from files
//   are shared by every check in the run.
import { PART_IDS } from "../lib/part-ids.mjs";
import { redact } from "../lib/secrets.mjs";
import { result } from "./common.mjs";
import * as s1 from "./s1-contract.mjs";
import * as s3 from "./s3-errors.mjs";
import * as s4 from "./s4-identity.mjs";
import * as s5 from "./s5-shared.mjs";

/** Registered check modules, in check order. */
export const MODULES = [s1, s3, s4, s5];

const ALL = ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9"];

/** Section 5.2, "Checks that apply", per shape. `custom`, `null` and any other shape apply every check. */
export const APPLIES = {
  "spa-direct": ["S1", "S2", "S3", "S4", "S9"],
  "spa-api": ["S1", "S2", "S3", "S4", "S7", "S8", "S9"],
  integration: ["S2", "S3", "S4", "S5", "S7", "S8", "S9"],
  "multi-tenant": ["S1", "S2", "S3", "S4", "S5", "S7", "S8", "S9"],
  platform: ALL,
  custom: ALL,
};

const TIERS = ["spa", "contract", "domain", "api", "worker", "control-plane", "data-plane", "bc-standard", "partner-api", "identity", "infra"];

/**
 * Section 5.2, "Tiers expected", per shape; "X or Y" lists both and an optional tier counts as
 * listed. For `custom`, `null` and any other shape, the listed tiers are the profiled ones. On
 * `spa-direct`, `contract` is listed too when `contract.path` is set ("S1 (if a contract exists)").
 */
export const SHAPE_TIERS = {
  "spa-direct": ["spa", "data-plane", "bc-standard", "identity"],
  "spa-api": ["spa", "contract", "api", "data-plane", "bc-standard", "identity"],
  integration: ["worker", "api", "partner-api", "data-plane", "bc-standard", "identity"],
  "multi-tenant": ["spa", "contract", "api", "worker", "data-plane", "identity"],
  platform: TIERS,
};

/** Judged parts of S1, S3, S4 and S5, which arrive with review. */
const JUDGED = new Set([
  "S1.schemas", "S3.refusals", "S4.api-token", "S4.outbound",
  "S5.atomic", "S5.idempotency", "S5.leader", "S5.queues", "S5.delta-sync", "S5.webhooks", "S5.fail-closed", "S5.revocation",
]);

const checkOf = (partId) => partId.slice(0, partId.indexOf("."));

/** The reason given for a part that is not built yet. */
export function PLACEHOLDER(partId) {
  const check = checkOf(partId);
  if (check === "S2") return "S2 arrives in WEBRIG v0.3.";
  if (partId === "S3.code-drift") return "S3.code-drift arrives in WEBRIG v0.3.";
  if (["S6", "S7", "S8", "S9"].includes(check)) return `${check} arrives in WEBRIG v0.4.`;
  if (JUDGED.has(partId)) return `${partId} is judged and arrives with review in WEBRIG v0.2.`;
  return `${partId} arrives in WEBRIG v0.2.`;
}

const hasContractPath = (profile) => typeof profile.contract?.path === "string" && profile.contract.path !== "";

/** Why the shape excludes a check, or null when it applies. */
function shapeReason(check, profile) {
  const shape = profile.shape;
  if (typeof shape === "string" && Object.hasOwn(APPLIES, shape) && !APPLIES[shape].includes(check)) {
    return `${check} does not apply to the ${shape} shape.`;
  }
  if (shape === "spa-direct" && check === "S1" && !hasContractPath(profile)) {
    return "S1 does not apply to the spa-direct shape without contract.path; set contract.path to run it.";
  }
  return null;
}

const tierText = (entry) => entry.split("|").join(" or ");

/**
 * Sorts the parts in scope into those that run, results for listed tiers no repo holds, and
 * skipped parts. In scope: every registered part with `checks` null, else every part of the
 * named checks, built or not. In `audit`, diff-only parts give no tier result either.
 */
function plan(ctx, checks, modules, audit = false) {
  const profile = ctx.ws.profile ?? {};
  const known = typeof profile.shape === "string" && Object.hasOwn(SHAPE_TIERS, profile.shape);
  const contractListed = profile.shape === "spa-direct" && hasContractPath(profile);
  const listed = (tier) => (known
    ? SHAPE_TIERS[profile.shape].includes(tier) || (contractListed && tier === "contract")
    : ctx.st.holdsTier(tier));
  const registered = new Map();
  for (const mod of modules) for (const part of mod.CHECK.parts) registered.set(part.id, part);
  const inScope = checks === null
    ? PART_IDS.filter((id) => registered.has(id))
    : PART_IDS.filter((id) => checks.includes(checkOf(id)));
  const runnable = new Set();
  const results = [];
  const skipped = [];
  for (const id of inScope) {
    const excluded = shapeReason(checkOf(id), profile);
    if (excluded) { skipped.push({ id, reason: excluded }); continue; }
    const part = registered.get(id);
    if (!part) { skipped.push({ id, reason: PLACEHOLDER(id) }); continue; }
    const entries = part.tiers ?? [];
    // Section 6.1: a part is excluded when a tier it reads is not listed for the shape.
    const unlisted = entries.find((entry) => !entry.split("|").some((tier) => listed(tier)));
    if (unlisted !== undefined) {
      skipped.push({ id, reason: known ? `${id} does not apply to the ${profile.shape} shape.`
        : `${id} does not apply because no repo profiles the ${tierText(unlisted)} tier.` });
      continue;
    }
    const missing = entries.filter((entry) => !entry.split("|").some((tier) => ctx.st.holdsTier(tier)));
    if (!missing.length) { runnable.add(id); continue; }
    // A diff-only part emits nothing in audit, a missing tier included (design spec section 8, call 2).
    // In a diff, each tree reports it, so it classifies as existing.
    if (audit && part.diffOnly === true) continue;
    const named = missing.map(tierText).join(" and ");
    const many = missing.length > 1;
    results.push({ id, status: "UNVERIFIED", repo: null, file: null, line: null, evidence: null,
      reason: `UNVERIFIED (tier missing): ${id} needs the ${named} tier${many ? "s" : ""}, which no profiled repo holds; add ${many ? "them" : "it"} to a repo's tiers or tierPaths.` });
  }
  return { runnable, results, skipped };
}

/** One location-less UNVERIFIED per part in `allowed`, for a module whose call threw `err`. */
function stopped(mod, allowed, err) {
  // Redacted on its own, so a secret pattern cannot run on into the sentence around it.
  const first = redact(String(err?.message ?? err).split(/\r?\n/)[0].trim().replace(/\.$/, ""));
  const check = mod.CHECK.id;
  return [...allowed].map((id) => result(id, "UNVERIFIED",
    `UNVERIFIED (candidate): check ${check} stopped with an error (${first || "no message"}), so its parts are not checked; report this error to the WEBRIG maintainers.`,
    { match: `${check} stopped with an error` }));
}

/**
 * Results of each module with a runnable part of the given kind, minus results of its parts that
 * may not run. A module that throws gives one UNVERIFIED per such part, and the others still run.
 */
function invoke(modules, runnable, diffOnly, call) {
  const out = [];
  for (const mod of modules) {
    const parts = mod.CHECK.parts;
    const allowed = new Set(parts.filter((p) => (p.diffOnly === true) === diffOnly && runnable.has(p.id)).map((p) => p.id));
    if (!allowed.size) continue;
    const own = new Set(parts.map((p) => p.id));
    let got;
    try {
      got = call(mod) ?? [];
    } catch (err) {
      out.push(...stopped(mod, allowed, err));
      continue;
    }
    for (const r of got) if (!own.has(r.id) || allowed.has(r.id)) out.push(r);
  }
  return out;
}

/**
 * Runs the parts in scope that are not diff-only. `audit` is true in audit mode, where diff-only
 * parts emit nothing; in a diff (each tree), they report a missing tier like any other part.
 * @param {{ ws: object, st: object, paired: (repoId: string) => boolean }} ctx
 * @param {{ checks?: string[]|null, modules?: object[], audit?: boolean }} [opts]
 * @returns {{ results: object[], skipped: { id: string, reason: string }[] }}
 */
export function runChecks(ctx, { checks = null, modules = MODULES, audit = false } = {}) {
  const p = plan(ctx, checks, modules, audit);
  return { results: [...p.results, ...invoke(modules, p.runnable, false, (mod) => mod.run(ctx))], skipped: p.skipped };
}

/**
 * Runs the diff-only parts in scope, comparing `head` with `base`. Tier results and skipped parts
 * are the same as runChecks gives for `head`; only the module results are new.
 * @param {object} head ctx of the head
 * @param {object} base ctx of the base
 * @param {{ changed: Map<string, unknown>, renames: Map<string, unknown> }} diff
 * @param {{ checks?: string[]|null, modules?: object[] }} [opts]
 */
export function runDiffChecks(head, base, diff, { checks = null, modules = MODULES } = {}) {
  const p = plan(head, checks, modules);
  const results = invoke(modules, p.runnable, true, (mod) => (typeof mod.runDiff === "function" ? mod.runDiff(head, base, diff) : []));
  return { results, skipped: p.skipped };
}
