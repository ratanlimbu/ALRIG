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
 *   Failing on existing findings is decided by exitCode, not here.
 * @returns {object[]} new result objects in head order, with `new` and `accepted` set
 */
export function classify(head, base, ctx) {
  const renamed = base.map((b) => {
    const to = b.file == null ? undefined : ctx.renames?.get(b.repo)?.get(b.file);
    return to ? { ...b, file: to } : b;
  });
  const baseFull = assignFingerprints(renamed);
  const baseFps = new Set(baseFull.map((b) => b.fingerprint));
  const baseLoc = new Set(baseFull.filter((b) => b.file != null).map((b) => JSON.stringify([b.repo, b.file, b.id])));
  const baseNoFile = new Set(baseFull.filter((b) => b.file == null).map((b) => JSON.stringify([b.id, b.status])));

  return assignFingerprints(head).map((h) => {
    let isNew;
    if (h.file == null) isNew = !baseNoFile.has(JSON.stringify([h.id, h.status]));
    else if (baseFps.has(h.fingerprint)) isNew = false;
    else {
      const lines = ctx.changed?.get(h.repo)?.get(h.file);
      const lineChanged = lines === null || (lines !== undefined && h.line != null && lines.has(h.line));
      isNew = lineChanged || !baseLoc.has(JSON.stringify([h.repo, h.file, h.id]));
    }
    return { ...h, new: isNew, accepted: ctx.acceptedFingerprints.has(h.fingerprint) };
  });
}

/** Audit: every result is new; only the accepted list applies. */
export function classifyAudit(head, acceptedFingerprints) {
  return assignFingerprints(head).map((h) => ({ ...h, new: true, accepted: acceptedFingerprints.has(h.fingerprint) }));
}
