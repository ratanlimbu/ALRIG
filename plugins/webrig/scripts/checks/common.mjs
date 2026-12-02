// Helpers shared by the check modules. Node 22+, no dependencies. Not a check module, and it
// imports no check module (so no import cycle can form).
import { shapesOf } from "../lib/js-shapes.mjs";
import { isSourceFile } from "../lib/files.mjs";
import { redact } from "../lib/secrets.mjs";

/**
 * A result of part `id`; `at` gives repo, file, line, evidence and match (each null when left
 * out). The reason passes through redact().
 */
export function result(id, status, reason, at = {}) {
  return { id, status, reason: redact(reason), repo: at.repo ?? null, file: at.file ?? null, line: at.line ?? null,
    evidence: at.evidence ?? null, match: at.match ?? null };
}

/** One location-less UNVERIFIED (needs spec) of part `id` about profile key `key`; `what` follows the prefix. */
export const needsSpec = (id, key, what) => result(id, "UNVERIFIED", `UNVERIFIED (needs spec): ${what}`, { match: key });

/**
 * The scan state's files for a profile ref `value` (repoId:path), or null after pushing into
 * `sink` the UNVERIFIED (needs spec) that says why: the repo is not profiled, or not checked out.
 * With `sourceFix`, only JS and TS files count, and a ref with none is refused too.
 * - `key`: the profile key, the refusal's match; `label`: how the reason names the value
 *   (default `key`); `so`: what is lost, as in "so <so>; ..."; `form`: the ref form to write;
 *   `sourceFix`: what to do when the ref names no JS or TS file.
 * @returns {{ repo: object, files: string[] } | null}
 */
export function profileRef(ctx, id, { key, label = key, value, so, form = "repoId:path", sourceFix = null }, sink) {
  const ref = ctx.st.refFiles(value);
  if (!ref?.repo) {
    const known = ref && ctx.ws.repos.some((r) => r.id === ref.repoId);
    sink.push(needsSpec(id, key, known
      ? `${label} ${value} is in repo ${ref.repoId}, which is not checked out, so ${so}; check the repo out.`
      : `${label} ${value} does not name a profiled repo, so ${so}; write it as ${form} with a repo id from the profile.`));
    return null;
  }
  if (sourceFix === null) return { repo: ref.repo, files: ref.files };
  const files = ref.files.filter(isSourceFile);
  if (!files.length) {
    sink.push(needsSpec(id, key, `${label} ${value} names no JS or TS file, so ${so}; ${sourceFix}.`));
    return null;
  }
  return { repo: ref.repo, files };
}

/**
 * True for a test file: `.test.` or `.spec.` before a JS or TS extension, or a path with a
 * `__tests__` segment (case-insensitive).
 */
export const isTestFile = (rel) => /\.(test|spec)\.[cm]?[jt]sx?$/i.test(rel) || /(^|\/)__tests__\//i.test(rel);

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
  return result(id, "UNVERIFIED", reason, { repo: repo.id, file: rel, match: `${repo.id}:${rel}` });
}

/**
 * Runs `each(info)` over the source files of `scope` (Map repoId -> Set rel), in repo order,
 * pushing into `out` a fileDoubt of part `id` for an unreadable or partial file. True when a
 * source file was in scope.
 */
export function eachFile(st, read, scope, id, what, out, each) {
  let examined = false;
  for (const repo of st.repos) {
    for (const rel of scope.get(repo.id) ?? []) {
      if (!isSourceFile(rel)) continue;
      examined = true;
      const info = read(repo, rel);
      if (!info) { out.push(fileDoubt(id, repo, rel, false, what)); continue; }
      each(info);
      if (info.shapes.partial) out.push(fileDoubt(id, repo, rel, true, what));
    }
  }
  return examined;
}
