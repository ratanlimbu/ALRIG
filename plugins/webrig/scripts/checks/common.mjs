// Helpers shared by the check modules. Node 22+, no dependencies. Not a check module, and it
// imports no check module (so no import cycle can form).
import { shapesOf } from "../lib/js-shapes.mjs";
import { redact } from "../lib/secrets.mjs";

/** The literal string of an Expr: a string, or a template with no substitution; else null. */
export function literal(e) {
  if (e?.kind === "string") return e.value;
  if (e?.kind === "template" && e.quasis.length === 1) return e.quasis[0];
  return null;
}

/**
 * Reads files once per run: { repo, rel, abs, shapes, lines } or null when unreadable.
 * Files are read only through the scan state's secret gate.
 * @param {object} st scan state
 */
export function reader(st) {
  const cache = new Map();
  return (repo, rel) => {
    const k = `${repo.id}\u0000${rel}`;
    if (!cache.has(k)) {
      const text = st.readSource(repo, rel);
      cache.set(k, text === null ? null
        : { repo, rel, abs: st.absOf(repo, rel), shapes: shapesOf(text, st.tsFor(repo)), lines: text.split(/\r\n|\r|\n/) });
    }
    return cache.get(k);
  };
}

/** The UNVERIFIED (candidate) of part `id` for a file that cannot be read, or whose reading stopped early. */
export function fileDoubt(id, repo, rel, partial, what) {
  const reason = partial
    ? `UNVERIFIED (candidate): reading this file stopped early, so ${what} after that point may be missed; reduce the nesting depth of the file.`
    : `UNVERIFIED (candidate): this file cannot be read, so ${what} in it are not checked; check that it is smaller than 2 MB.`;
  return { id, status: "UNVERIFIED", reason: redact(reason), repo: repo.id, file: rel, line: null, evidence: null, match: `${repo.id}:${rel}` };
}
