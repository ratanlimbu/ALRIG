// S3 errors: message-text matching and the SPA rendering of error codes (DESIGN.md 6.2 S3).
// Node 22+, no dependencies. Check module of checks/index.mjs. Error-code drift (S3.code-drift)
// arrives in v0.3 and S3.refusals is judged; the registry gives both their placeholders.
//
// run(ctx) gives:
// - S3.message-text, over the source files of the `api` tier plus errors.mapPath: a FAIL at each
//   - comparison (=== == !== !=) of an expression ending in `.message` with a string or template;
//   - call of includes, startsWith, endsWith, match or test whose receiver or an argument ends in
//     `.message` (a bare `message` variable does not count).
//   Where errors.alCodeSource is "message-prefix", a match/test whose regex is a regex literal with
//   source equal to errors.alCodePattern (flags ignored), `new RegExp("<alCodePattern>")`, or a
//   one-name identifier the same file binds only to either, is allowed. With "message-prefix" and
//   errors.alCodePattern not set, one location-less UNVERIFIED (needs spec) names the key and each
//   match/test on `.message` is UNVERIFIED (candidate) instead of FAIL (it may be the prefix parse).
// - S3.render:
//   - codes from the export errors.codesExport of the files under errors.codesPath: an object
//     literal's keys; an enum's member values when string literals, else member names; an array's
//     strings (any other item is an individual UNVERIFIED (candidate)); any other export form is one
//     UNVERIFIED (candidate). Shapes give an enum as an object literal that no `assigns` entry holds
//     (a const, `exports.X =` or `module.exports =` object always is an assigns value), so a named
//     export of that kind is read as an enum.
//   - a FAIL at each code's definition when no string literal under errors.renderPath equals it.
//     Literals are read from the Shapes: strings and substitution-free templates anywhere in call
//     arguments and receivers, assigned and exported values, comparisons (switch case labels
//     included), object values and keys, and array items. A code missing while a render file is
//     partial or unreadable is UNVERIFIED. Known limits: JSX text and JSX attribute strings are not
//     seen (Shapes keep a JSX element as one `other`), so a code rendered only there gives a FAIL.
//   - correlation candidate: in errors.mapPath, an object-literal argument of a call ending in
//     json or send with a `code` property and no correlation property is UNVERIFIED (candidate).
//   - errors.codesPath, codesExport, renderPath or mapPath not set: one location-less
//     UNVERIFIED (needs spec) naming the key (mapPath for the correlation candidate only).
// Each part gives one location-less PASS when it examined something and found nothing else.
// Files are read only through the scan state's secret-gated lists (ctx.st).
import { shapesOf } from "../lib/js-shapes.mjs";
import { isSourceFile } from "../lib/files.mjs";
import { redact } from "../lib/secrets.mjs";
import { unverified, lineText, describe } from "./s1-routes.mjs";

const TEXT = "S3.message-text";
const RENDER = "S3.render";

export const CHECK = { id: "S3", parts: [
  { id: TEXT, tiers: ["api"], diffOnly: false },
  { id: RENDER, tiers: ["spa", "contract"], diffOnly: false },
] };

const MATCHERS = new Set(["includes", "startsWith", "endsWith", "match", "test"]);
const BODY_CALLS = new Set(["json", "send"]);

const isStr = (v) => typeof v === "string" && v !== "";
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** An S3 result on the shared S1 builder; the reason passes through redact(). */
const result = (id, status, reason, at = {}) => ({ ...unverified(redact(reason), at), id, status });

/** One location-less UNVERIFIED (needs spec) about an errors.* profile key. */
const needsSpec = (id, key, what) => result(id, "UNVERIFIED", `UNVERIFIED (needs spec): ${what}`, { match: key });

/** The literal string of an Expr: a string, or a template with no substitution; else null. */
function literal(e) {
  if (e?.kind === "string") return e.value;
  if (e?.kind === "template" && e.quasis.length === 1) return e.quasis[0];
  return null;
}

/** True for `x.message` / `x["message"]` (a path of two names or more ending in message). */
const endsInMessage = (e) => e?.kind === "ident" && e.path.length >= 2 && e.path[e.path.length - 1] === "message";

/** A string or template literal (with or without substitutions). */
const isText = (e) => e?.kind === "string" || e?.kind === "template";

/** A short, stable text for a call: receiver, callee and described arguments. */
function callText(call) {
  const head = call.receiver ? `${describe(call.receiver)}.${call.callee.join(".")}` : call.callee.join(".");
  return `${head}(${call.args.map(describe).join(", ")})`;
}

/**
 * Reads files once per run: { repo, rel, shapes, lines } or null when unreadable.
 * @param {object} st scan state
 */
function reader(st) {
  const cache = new Map();
  return (repo, rel) => {
    const k = `${repo.id}\u0000${rel}`;
    if (!cache.has(k)) {
      const text = st.readSource(repo, rel);
      cache.set(k, text === null ? null : { repo, rel, shapes: shapesOf(text, st.tsFor(repo)), lines: text.split(/\r\n|\r|\n/) });
    }
    return cache.get(k);
  };
}

/** The UNVERIFIED (candidate) for a file that cannot be read, or whose reading stopped early. */
function fileDoubt(id, repo, rel, partial, what) {
  const reason = partial
    ? `UNVERIFIED (candidate): reading this file stopped early, so ${what} after that point may be missed; reduce the nesting depth of the file.`
    : `UNVERIFIED (candidate): this file cannot be read, so ${what} in it are not checked; check that it is smaller than 2 MB.`;
  return result(id, "UNVERIFIED", reason, { repo: repo.id, file: rel, match: `${repo.id}:${rel}` });
}

/**
 * Source files of an errors.* ref: { repo, files }, or null after pushing the UNVERIFIED (needs
 * spec) that says why (key not set, no profiled repo that is checked out, or no JS or TS file).
 */
function refOf(ctx, id, key, value, sink) {
  if (!isStr(value)) {
    sink.push(needsSpec(id, key, `${key} is not set, so ${WHAT[key]} not checked; run scan or set ${key}.`));
    return null;
  }
  const ref = ctx.st.refFiles(value);
  if (!ref?.repo) {
    const known = ref && ctx.ws.repos.some((r) => r.id === ref.repoId);
    sink.push(needsSpec(id, key, known
      ? `${key} ${value} is in repo ${ref.repoId}, which is not checked out, so ${WHAT[key]} not checked; check the repo out.`
      : `${key} ${value} does not name a profiled repo, so ${WHAT[key]} not checked; write it as repoId:path with a repo id from the profile.`));
    return null;
  }
  const files = ref.files.filter(isSourceFile);
  if (!files.length) {
    sink.push(needsSpec(id, key, `${key} ${value} names no JS or TS file, so ${WHAT[key]} not checked; correct ${key}.`));
    return null;
  }
  return { repo: ref.repo, files };
}

const WHAT = {
  "errors.codesPath": "the error codes are",
  "errors.codesExport": "the error codes are",
  "errors.renderPath": "the rendering of error codes is",
  "errors.mapPath": "error bodies are",
};

// ---------------------------------------------------------------- S3.message-text

/** True when `e` is the alCodePattern regex: a literal with that source, or new RegExp("<pattern>"). */
const isPatternRegex = (e, pattern) => (e?.kind === "regex" && e.source === pattern)
  || (e?.kind === "call" && !e.receiver && e.callee.length === 1 && e.callee[0] === "RegExp" && literal(e.args[0]) === pattern);

/** True when the regex of a match/test call is the alCodePattern, directly or through a binding in the same file. */
function allowedRegex(call, shapes, pattern) {
  const name = call.callee[call.callee.length - 1];
  let e;
  if (name === "test") e = call.receiver ?? (call.callee.length === 2 ? { kind: "ident", path: [call.callee[0]] } : null);
  else if (name === "match") e = call.args[0];
  else return false;
  if (isPatternRegex(e, pattern)) return true;
  if (e?.kind !== "ident" || e.path.length !== 1) return false;
  const bound = shapes.assigns.filter((a) => a.target.length === 1 && a.target[0] === e.path[0]);
  return bound.length > 0 && bound.every((a) => isPatternRegex(a.value, pattern));
}

function messageText(ctx, read) {
  const st = ctx.st;
  const errors = isObj(ctx.ws.profile?.errors) ? ctx.ws.profile.errors : {};
  const prefix = errors.alCodeSource === "message-prefix";
  const pattern = prefix && isStr(errors.alCodePattern) ? errors.alCodePattern : null;
  // message-prefix without its pattern: a match/test may be the prefix parse, which cannot be told apart.
  const noPattern = prefix && pattern === null;
  // The api tier's files, then those of errors.mapPath, each once.
  const scope = new Map(st.repos.map((r) => [r.id, new Set()]));
  for (const [id, files] of st.tierFiles("api")) for (const f of files) scope.get(id).add(f);
  const map = isStr(errors.mapPath) ? st.refFiles(errors.mapPath) : null;
  if (map?.repo) for (const f of map.files) scope.get(map.repo.id).add(f);

  const out = noPattern
    ? [needsSpec(TEXT, "errors.alCodePattern", "errors.alCodePattern is not set while errors.alCodeSource is message-prefix, so a parse of the code prefix cannot be told from message-text matching; set it to the pattern that reads the code prefix.")]
    : [];
  let examined = false;
  for (const repo of st.repos) {
    for (const rel of scope.get(repo.id)) {
      if (!isSourceFile(rel)) continue;
      examined = true;
      const info = read(repo, rel);
      if (!info) { out.push(fileDoubt(TEXT, repo, rel, false, "message-text matches")); continue; }
      const found = [];
      const fail = (line, match, doubt = false) => found.push({ line, match, doubt });
      for (const c of info.shapes.compares) {
        if ((endsInMessage(c.left) && isText(c.right)) || (endsInMessage(c.right) && isText(c.left))) {
          fail(c.line, `${describe(c.left)} ${c.op} ${describe(c.right)}`);
        }
      }
      for (const call of info.shapes.calls) {
        const name = call.callee[call.callee.length - 1];
        if (!MATCHERS.has(name)) continue;
        // The receiver ends in .message: err.message.includes(…), (await f()).message.match(…).
        const before = call.callee.slice(0, -1);
        const onMessage = before[before.length - 1] === "message" && (before.length >= 2 || call.receiver !== undefined);
        if (!onMessage && !call.args.some(endsInMessage)) continue;
        if (pattern !== null && allowedRegex(call, info.shapes, pattern)) continue;
        fail(call.line, callText(call), noPattern && (name === "match" || name === "test"));
      }
      found.sort((a, b) => a.line - b.line);
      for (const f of found) {
        const at = { repo: repo.id, file: rel, line: f.line, evidence: lineText(info.lines, f.line), match: redact(f.match) };
        out.push(f.doubt
          ? result(TEXT, "UNVERIFIED", "UNVERIFIED (candidate): this match or test on the error message may parse the code prefix, but errors.alCodePattern is not set, so it is not checked; set errors.alCodePattern.", at)
          : result(TEXT, "FAIL", "Error handling matches on translatable message text; match on the error code instead.", at));
      }
      if (info.shapes.partial) out.push(fileDoubt(TEXT, repo, rel, true, "message-text matches"));
    }
  }
  if (!out.length && examined) {
    out.push(result(TEXT, "PASS", "No error handling matches on message text.", { match: "no message-text matching" }));
  }
  return out;
}

// ---------------------------------------------------------------- S3.render

/** Codes of one export: { codes: [{ code, line }], doubts: Result[] }. */
function codesOf(name, value, enumLike, at, lines) {
  const codes = [];
  const doubts = [];
  const loc = (line, match) => ({ ...at, line, evidence: lineText(lines, line), match: redact(match) });
  if (value.kind === "object") {
    for (const p of value.props) {
      const code = enumLike && p.value.kind === "string" ? p.value.value : p.key;
      codes.push({ code, line: p.value.line });
    }
  } else if (value.kind === "array") {
    for (const item of value.items) {
      if (item.kind === "string") { codes.push({ code: item.value, line: item.line }); continue; }
      doubts.push(result(RENDER, "UNVERIFIED", `UNVERIFIED (candidate): this ${name} entry is not a string literal, so its code is not checked; write the code as a string literal.`,
        loc(item.line, `${name} ${describe(item)}`)));
    }
  } else {
    doubts.push(result(RENDER, "UNVERIFIED", `UNVERIFIED (candidate): ${name} is not an object literal, a string enum or an array of strings, so its codes are not checked; export the codes as one of those.`,
      loc(value.line, `${name} = ${describe(value)}`)));
  }
  return { codes, doubts };
}

/** Every string literal (and substitution-free template) the Shapes of a file expose, into `into`. */
function collectLiterals(shapes, into) {
  const seen = new Set();
  const walk = (e) => {
    if (!e || typeof e !== "object" || seen.has(e)) return;
    seen.add(e);
    const s = literal(e);
    if (s !== null) into.add(s);
    if (e.kind === "object") for (const p of e.props) { into.add(p.key); walk(p.value); }
    else if (e.kind === "array") for (const x of e.items) walk(x);
    else if (e.kind === "call") { walk(e.receiver); for (const a of e.args) walk(a); }
  };
  for (const c of shapes.calls) { walk(c.receiver); for (const a of c.args) walk(a); }
  for (const a of shapes.assigns) walk(a.value);
  for (const c of shapes.compares) { walk(c.left); walk(c.right); }
  for (const v of shapes.exports.values()) walk(v);
}

/** Object names that carry the correlation id: correlationId, correlation_id and the header in camelCase. */
function correlationNames(header) {
  const names = new Set(["correlationId", "correlation_id"]);
  if (isStr(header)) {
    // "X-Correlation-Id" -> words x, correlation, id -> "xCorrelationId"; without a leading x-, "correlationId".
    const words = header.split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
    const camel = (ws) => ws.map((w, i) => (i ? w[0].toUpperCase() + w.slice(1) : w)).join("");
    if (words.length) names.add(camel(words));
    if (words.length > 1 && words[0] === "x") names.add(camel(words.slice(1)));
  }
  return names;
}

function render(ctx, read) {
  const errors = isObj(ctx.ws.profile?.errors) ? ctx.ws.profile.errors : {};
  const keys = [];
  const codesRef = refOf(ctx, RENDER, "errors.codesPath", errors.codesPath, keys);
  const exportName = isStr(errors.codesExport) ? errors.codesExport : null;
  if (exportName === null) {
    keys.push(needsSpec(RENDER, "errors.codesExport", "errors.codesExport is not set, so the error codes are not checked; set it to the name of the export under errors.codesPath that holds the codes."));
  }
  const renderRef = refOf(ctx, RENDER, "errors.renderPath", errors.renderPath, keys);
  const mapRef = refOf(ctx, RENDER, "errors.mapPath", errors.mapPath, keys);

  const exportDoubts = [];
  const renderDoubts = [];
  const codeResults = [];
  let examined = false;

  if (codesRef && exportName !== null && renderRef) {
    // Codes, in file order.
    const codes = [];
    let exported = false;
    for (const rel of codesRef.files) {
      const info = read(codesRef.repo, rel);
      if (!info) { exportDoubts.push(fileDoubt(RENDER, codesRef.repo, rel, false, "error codes")); continue; }
      const value = info.shapes.exports.get(exportName);
      if (value) {
        exported = true;
        const enumLike = exportName !== "default" && value.kind === "object" && !info.shapes.assigns.some((a) => a.value === value);
        const at = { repo: codesRef.repo.id, file: rel };
        const got = codesOf(exportName, value, enumLike, at, info.lines);
        exportDoubts.push(...got.doubts);
        for (const c of got.codes) codes.push({ ...c, ...at, lines: info.lines });
      }
      if (info.shapes.partial) exportDoubts.push(fileDoubt(RENDER, codesRef.repo, rel, true, "error codes"));
    }
    if (!exported && !exportDoubts.length) {
      exportDoubts.push(needsSpec(RENDER, "errors.codesExport", `no file under errors.codesPath exports ${exportName}, so no error code is checked; check errors.codesExport and errors.codesPath.`));
    }

    // String literals under renderPath.
    const rendered = new Set();
    for (const rel of renderRef.files) {
      const info = read(renderRef.repo, rel);
      if (!info) { renderDoubts.push(fileDoubt(RENDER, renderRef.repo, rel, false, "rendered codes")); continue; }
      collectLiterals(info.shapes, rendered);
      if (info.shapes.partial) renderDoubts.push(fileDoubt(RENDER, renderRef.repo, rel, true, "rendered codes"));
    }
    const renderPath = errors.renderPath;
    for (const c of codes) {
      examined = true;
      if (rendered.has(c.code)) continue;
      const at = { repo: c.repo, file: c.file, line: c.line, evidence: lineText(c.lines, c.line), match: redact(c.code) };
      codeResults.push(renderDoubts.length
        ? result(RENDER, "UNVERIFIED", `UNVERIFIED (candidate): error code ${c.code} was not found under ${renderPath}, but a file there could not be read in full, so it may be rendered; make that file readable, or add the code.`, at)
        : result(RENDER, "FAIL", `Error code ${c.code} is not rendered by the SPA; add it to ${renderPath} or map it to a rendered code.`, at));
    }
  }

  // Correlation candidate: error bodies in errors.mapPath.
  const bodies = [];
  if (mapRef) {
    const names = correlationNames(ctx.ws.profile?.observability?.correlationHeader);
    for (const rel of mapRef.files) {
      examined = true;
      const info = read(mapRef.repo, rel);
      if (!info) { bodies.push(fileDoubt(RENDER, mapRef.repo, rel, false, "error bodies")); continue; }
      for (const call of info.shapes.calls) {
        if (!BODY_CALLS.has(call.callee[call.callee.length - 1])) continue;
        for (const body of call.args) {
          if (body.kind !== "object") continue;
          const props = body.props.map((p) => p.key);
          if (!props.includes("code") || props.some((k) => names.has(k))) continue;
          bodies.push(result(RENDER, "UNVERIFIED", `UNVERIFIED (candidate): this error body has a code but no correlation id, so the failure cannot be traced; add ${[...names].filter((n) => n !== "correlation_id").join(" or ")} to the body.`,
            { repo: mapRef.repo.id, file: rel, line: call.line, evidence: lineText(info.lines, call.line),
              match: redact(`${call.callee[call.callee.length - 1]}(${describe(body)})`) }));
        }
      }
      if (info.shapes.partial) bodies.push(fileDoubt(RENDER, mapRef.repo, rel, true, "error bodies"));
    }
  }

  const out = [...keys, ...exportDoubts, ...renderDoubts, ...codeResults, ...bodies];
  if (!out.length && examined) {
    out.push(result(RENDER, "PASS", "Every error code is rendered by the SPA and every error body carries a correlation id.", { match: "error codes rendered" }));
  }
  return out;
}

/**
 * S3.message-text and S3.render results.
 * @param {{ ws: object, st: object }} ctx
 */
export function run(ctx) {
  const read = reader(ctx.st);
  return [...messageText(ctx, read), ...render(ctx, read)];
}
