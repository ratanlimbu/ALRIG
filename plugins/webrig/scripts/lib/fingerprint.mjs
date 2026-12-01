// Stable fingerprints for results (DESIGN.md 6.3, 23.6). Not on the guard hot path.
import { createHash } from "node:crypto";

/** @param {string} text */
export const normaliseEvidence = (text) => String(text).replace(/\s+/g, " ").trim();

/**
 * The text a result is identified by: its `match` (the redacted matched text of a pattern-ban or
 * forbidden finding) when it has one, else its evidence. `match` is never written to a report.
 * @param {{ match?: string|null, evidence: string|null }} r
 */
const keyText = (r) => normaliseEvidence(r.match ?? r.evidence ?? "");

/** @param {{ id: string, repo: string|null, file: string|null, evidence: string|null, match?: string|null, occurrence: number }} r */
export function fingerprint(r) {
  const key = [r.id, r.repo ?? "", r.file ?? "", keyText(r), String(r.occurrence)].join("\u0000");
  return createHash("sha256").update(key).digest("hex").slice(0, 32);
}

/**
 * Returns new result objects, in input order, with `fingerprint` set. Within each
 * (repo, file, id, normalised match or evidence) group, occurrence is 0, 1, ... by line.
 * @param {object[]} results
 */
export function assignFingerprints(results) {
  const groups = new Map();
  results.forEach((r, i) => {
    const k = JSON.stringify([r.repo ?? "", r.file ?? "", r.id, keyText(r)]);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(i);
  });
  const occurrence = new Array(results.length).fill(0);
  for (const idx of groups.values()) {
    idx.sort((a, b) => (results[a].line ?? 0) - (results[b].line ?? 0) || a - b);
    idx.forEach((i, n) => { occurrence[i] = n; });
  }
  return results.map((r, i) => ({ ...r, fingerprint: fingerprint({ ...r, occurrence: occurrence[i] }) }));
}
