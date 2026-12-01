import { test } from "node:test";
import assert from "node:assert/strict";
import { PART_IDS, isResultId } from "../../plugins/webrig/scripts/lib/part-ids.mjs";
import { fingerprint, normaliseEvidence, assignFingerprints } from "../../plugins/webrig/scripts/lib/fingerprint.mjs";

const base = { id: "S4.isolation", repo: "web", file: "src/a.ts", evidence: "const x = 1;", occurrence: 0 };

test("registry has 49 unique part ids", () => {
  assert.equal(PART_IDS.length, 49);
  assert.equal(new Set(PART_IDS).size, 49);
  assert.equal(PART_IDS[0], "S1.handlers");
  assert.equal(PART_IDS[48], "S9.retention");
});

test("isResultId", () => {
  assert.ok(isResultId("S4.isolation"));
  assert.ok(!isResultId("S4-binding"));
  assert.ok(isResultId("invariant.no-cp"));
  assert.ok(isResultId("forbidden.a_b.c"));
  assert.ok(!isResultId("invariant."));
  assert.ok(!isResultId("invariant.a b"));
  for (const id of ["secrets.scan", "profile.missing-key", "profile.stale", "profile.changed", "runner.no-base", "runner.no-typescript"]) {
    assert.ok(isResultId(id), id);
  }
  assert.ok(!isResultId("runner.other"));
});

test("normaliseEvidence collapses whitespace and CR", () => {
  assert.equal(normaliseEvidence("  a \r\n\t b  "), "a b");
});

test("indentation and CRLF do not change the fingerprint", () => {
  const a = fingerprint({ ...base, evidence: "if (a) {\n  b();\n}" });
  const b = fingerprint({ ...base, evidence: "    if (a) {\r\n\t\tb();\r\n    }  " });
  assert.equal(a, b);
});

test("occurrence changes the fingerprint", () => {
  assert.notEqual(fingerprint(base), fingerprint({ ...base, occurrence: 1 }));
});

test("fingerprint is 32 hex and hides the evidence", () => {
  const f = fingerprint({ ...base, evidence: "SuperSecretText" });
  assert.match(f, /^[0-9a-f]{32}$/);
  assert.ok(!f.includes("SuperSecretText"));
  assert.match(fingerprint({ id: "x", repo: null, file: null, evidence: null, occurrence: 0 }), /^[0-9a-f]{32}$/);
});

test("assignFingerprints numbers identical findings by line, keeps order, does not mutate", () => {
  const mk = (line, evidence = "bad()") => ({ id: "S4.spa", status: "FAIL", reason: "r", repo: "web", file: "a.ts", line, evidence });
  const input = [mk(9), mk(3), mk(5, "other()")];
  const out = assignFingerprints(input);
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((r) => r.line), [9, 3, 5]);
  assert.equal(out[1].fingerprint, fingerprint({ ...base, id: "S4.spa", repo: "web", file: "a.ts", evidence: "bad()", occurrence: 0 }));
  assert.equal(out[0].fingerprint, fingerprint({ ...base, id: "S4.spa", repo: "web", file: "a.ts", evidence: "bad()", occurrence: 1 }));
  assert.equal(out[2].fingerprint, fingerprint({ ...base, id: "S4.spa", repo: "web", file: "a.ts", evidence: "other()", occurrence: 0 }));
  assert.equal(input[0].fingerprint, undefined);
  assert.notEqual(out[0], input[0]);
});

test("a match, when given, is the fingerprint's text instead of the evidence", () => {
  const a = fingerprint({ ...base, evidence: "const a = \"x\"; log(a);", match: "log(" });
  const b = fingerprint({ ...base, evidence: "const total = 'x'; log(total);", match: "log(" });
  assert.equal(a, b);
  assert.notEqual(a, fingerprint({ ...base, evidence: "const a = \"x\"; log(a);" }));
  const [x, y] = assignFingerprints([{ ...base, line: 1, match: "log(", evidence: "one" }, { ...base, line: 2, match: "log(", evidence: "two" }]);
  assert.notEqual(x.fingerprint, y.fingerprint, "two matches of the same text are occurrences 0 and 1");
});
