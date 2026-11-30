// New-versus-existing classification (DESIGN.md 6.1, 23.6). Pure: no git, no file access.
import { assignFingerprints } from "./fingerprint.mjs";

/**
 * @typedef {import("./fingerprint.mjs").Result} Result
 * @param {object[]} head results at the head
 * @param {object[]} base results at the base
 * @param {{ renames: Map<string, Map<string,string>>,
 *           changed: Map<string, Map<string, Set<number>|null>>,
 *           acceptedFingerprints: Set<string> }} ctx
 *   `changed` maps repo id to file to changed head lines; a `null` value means every line changed.
 *   A finding with a file but no line is on a changed line when its file appears in `changed`
 *   with any change. Each base finding excuses at most one head finding.
 *   Failing on existing findings is decided by exitCode, not here.
 * @returns {object[]} new result objects in head order, with `new` and `accepted` set
 */
export function classify(head, base, ctx) {
  const renamed = base.map((b) => {
    const to = b.file == null ? undefined : ctx.renames?.get(b.repo)?.get(b.file);
    return to ? { ...b, file: to } : b;
  });
  const baseFull = assignFingerprints(renamed);
  const bump = (m, k, d) => m.set(k, (m.get(k) ?? 0) + d);
  const take = (m, k) => { if ((m.get(k) ?? 0) > 0) { bump(m, k, -1); return true; } return false; };
  const locKey = (x) => JSON.stringify([x.repo, x.file, x.id]);
  const fpLeft = new Map();
  const locLeft = new Map();
  const noFileLeft = new Map();
  for (const b of baseFull) {
    if (b.file == null) bump(noFileLeft, JSON.stringify([b.repo, b.id, b.status]), 1);
    else { bump(fpLeft, b.fingerprint, 1); bump(locLeft, locKey(b), 1); }
  }

  const headFull = assignFingerprints(head);
  const isNew = headFull.map(() => true);
  const unchanged = [];
  const changedIdx = [];
  headFull.forEach((h, i) => {
    if (h.file == null) { isNew[i] = !take(noFileLeft, JSON.stringify([h.repo, h.id, h.status])); return; }
    const lines = ctx.changed?.get(h.repo)?.get(h.file);
    const changed = lines === null || (lines !== undefined && (h.line == null ? lines.size > 0 : lines.has(h.line)));
    (changed ? changedIdx : unchanged).push(i);
  });
  // Each base finding excuses at most one head finding. Three passes: fingerprint on unchanged
  // lines, (repo, file, id) fallback on unchanged lines, then fingerprint on changed lines
  // (a re-indented line keeps its fingerprint).
  const byFingerprint = (i) => {
    const h = headFull[i];
    if ((fpLeft.get(h.fingerprint) ?? 0) > 0 && (locLeft.get(locKey(h)) ?? 0) > 0) {
      bump(fpLeft, h.fingerprint, -1);
      bump(locLeft, locKey(h), -1);
      isNew[i] = false;
      return true;
    }
    return false;
  };
  const rest = unchanged.filter((i) => !byFingerprint(i));
  for (const i of rest) if (take(locLeft, locKey(headFull[i]))) isNew[i] = false;
  for (const i of changedIdx) byFingerprint(i);

  return headFull.map((h, i) => ({ ...h, new: isNew[i], accepted: ctx.acceptedFingerprints.has(h.fingerprint) }));
}

/** Audit: every result is new; only the accepted list applies. */
export function classifyAudit(head, acceptedFingerprints) {
  return assignFingerprints(head).map((h) => ({ ...h, new: true, accepted: acceptedFingerprints.has(h.fingerprint) }));
}
