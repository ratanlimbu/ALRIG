import { redact } from "./secrets.mjs";

/** @typedef {{ id: string, status: "PASS"|"FAIL"|"UNVERIFIED", reason: string,
 *   repo: string|null, file: string|null, line: number|null, evidence: string|null,
 *   fingerprint?: string, new?: boolean, accepted?: boolean }} Result */

const SARIF_SCHEMA = "https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/schemas/sarif-schema-2.1.0.json";

const cleanEvidence = (e) => (e == null ? null : redact(e));

/**
 * JSON report (DESIGN section 17).
 * @param {{ mode: string, bases: Record<string,string>, results: Result[], skipped?: { id: string, reason: string }[] }} p
 */
export function toJson({ mode, bases, results, skipped = [] }) {
  return JSON.stringify({
    schemaVersion: 1,
    mode,
    bases,
    results: results.map((x) => ({
      id: x.id,
      status: x.status,
      reason: x.reason,
      repo: x.repo ?? null,
      file: x.file ?? null,
      line: x.line ?? null,
      fingerprint: x.fingerprint ?? null,
      evidence: cleanEvidence(x.evidence),
      new: x.new === true,
      accepted: x.accepted === true,
    })),
    skipped: skipped.map((x) => ({ id: x.id, reason: x.reason })),
  }, null, 2);
}

/**
 * SARIF 2.1.0 report with one run. Locations in the primary repo (the profile's own) are plain
 * repo-relative paths, which code scanning resolves against the checkout; locations in another
 * repo carry that repo's id as uriBaseId, described in originalUriBaseIds. A result with no
 * location points at the profile file, `profileRel`, in the primary form. Parts not run are listed
 * in runs[0].properties.skipped.
 * @param {{ results: Result[], profileRel: string, primaryRepo?: string|null,
 *   accepted?: { fingerprint: string, reason?: string }[], skipped?: { id: string, reason: string }[] }} p
 */
export function toSarif({ results, profileRel, primaryRepo = null, accepted = [], skipped = [] }) {
  const reasons = new Map(accepted.map((a) => [a.fingerprint, a.reason]));
  const rules = [];
  const seen = new Set();
  const out = [];
  const baseIds = {};
  const posix = (p) => String(p).replaceAll("\\", "/");
  for (const x of results) {
    if (seen.has(x.id) === false) { seen.add(x.id); rules.push({ id: x.id }); }
    if (x.status === "PASS") continue;
    const isNew = x.new === true;
    const located = x.file != null;
    const artifactLocation = { uri: posix(located ? x.file : profileRel) };
    if (located && x.repo != null && x.repo !== "" && x.repo !== primaryRepo) {
      artifactLocation.uriBaseId = x.repo;
      baseIds[x.repo] = { description: { text: `Repository ${x.repo}` } };
    }
    const res = {
      ruleId: x.id,
      level: isNew && x.status === "FAIL" ? "error" : "note",
      message: { text: x.reason },
      locations: [{ physicalLocation: { artifactLocation, region: { startLine: located && x.line ? x.line : 1 } } }],
      partialFingerprints: { "webrig/v1": x.fingerprint },
      baselineState: isNew ? "new" : "unchanged",
    };
    const ev = cleanEvidence(x.evidence);
    if (ev !== null) res.properties = { evidence: ev };
    if (x.accepted === true) {
      res.suppressions = [{ kind: "external", justification: reasons.get(x.fingerprint) ?? x.reason }];
    }
    out.push(res);
  }
  return JSON.stringify({
    $schema: SARIF_SCHEMA,
    version: "2.1.0",
    runs: [{ tool: { driver: { name: "webrig", rules } },
      ...(Object.keys(baseIds).length ? { originalUriBaseIds: baseIds } : {}), results: out,
      properties: { skipped: skipped.map((x) => ({ id: x.id, reason: x.reason })) } }],
  }, null, 2);
}

/**
 * Exit code 0 or 1. Code 2 (runner could not run) is the runner's job.
 * @param {Result[]} results
 * @param {{ failOn: "new"|"any", failOnUnverified: boolean }} ci
 * @param {"diff"|"audit"} mode
 */
export function exitCode(results, ci, mode) {
  for (const x of results) {
    if (x.accepted === true) continue;
    const counts = x.new === true || ci.failOn === "any" || mode === "audit";
    if (counts === false) continue;
    if (x.status === "FAIL") return 1;
    if (x.status === "UNVERIFIED" && ci.failOnUnverified === true) return 1;
  }
  return 0;
}
