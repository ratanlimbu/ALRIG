// Guard time budgets (design section 23.9). Kept out of the parallel suite (*.test.mjs) because
// concurrent test files skew the timings; CI runs this file serially:
//   node --test --test-concurrency=1 tests/webrig/budget/guard-budget.bench.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir, initRepo, runNode, PLUGIN, nodeStartupMedianMs, guardBudgetMs } from "../helpers.mjs";

const GUARD = join(PLUGIN, "scripts", "guard.mjs");

function guard(mode, cwd, tool_name, tool_input, env = {}) {
  const input = JSON.stringify({ cwd, tool_name, tool_input, hook_event_name: "PreToolUse" });
  return runNode(GUARD, [mode], { cwd, input, env: { CLAUDE_PLUGIN_DATA: join(cwd, "..", "cache"), ...env } });
}

function repo(t, files = {}) {
  const ws = tempDir("wr-bench-", t);
  const root = join(ws, "app");
  initRepo(root, { "src/a.ts": "export const a = 1;\n", ...files });
  return root;
}

/** Median guard-ms of three warm runs (after one warm-up), each exiting 0. */
function warmMedian(run) {
  run();
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const r = run();
    assert.equal(r.code, 0, r.stderr);
    const m = /guard-ms=([\d.]+)/.exec(r.stderr);
    assert.ok(m, `no timing in: ${r.stderr}`);
    samples.push(Number(m[1]));
  }
  return { samples, median: [...samples].sort((a, b) => a - b)[1] };
}

function assertWithinBudget({ samples, median }) {
  const startup = nodeStartupMedianMs();
  const budget = guardBudgetMs(startup);
  assert.ok(median < budget,
    `guard-ms samples ${samples.join(", ")}; node start-up median ${startup.toFixed(2)} ms; budget ${budget.toFixed(2)} ms`);
  return startup;
}

const TIMING = { WEBRIG_GUARD_TIMING: "1" };

test("read guard: own work within the start-up-relative budget warm (median of 3), Node start-up under a third of the timeout", (t) => {
  const root = repo(t);
  const input = { file_path: join(root, "src", "a.ts") };
  const startup = assertWithinBudget(warmMedian(() => guard("read", root, "Read", input, TIMING)));
  assert.ok(startup < 3334, `node start-up ${startup} ms`);
});

test("write guard: an ordinary Edit in a profiled workspace stays within the start-up-relative budget warm (median of 3)", (t) => {
  const profile = {
    schemaVersion: 1,
    repos: [{ id: "app", path: ".", tiers: ["spa", "api"], tierPaths: { spa: "apps/web", api: "apps/api" } }],
    forbidden: [{ id: "no-bc-from-browser", rule: "The browser never calls Business Central.",
      pattern: "api\\.businesscentral\\.dynamics\\.com", in: ["spa"] }],
    invariants: [
      { id: "shared-state-through-interface", source: "D17", kind: "import-ban", module: "redis", allowedIn: ["app:src/shared-state/**"] },
      { id: "no-control-plane-on-request-path", source: "D20", kind: "call-ban", client: "app:src/bc/host-client.ts", bannedIn: ["app:src/modules/**"] },
    ],
  };
  const root = repo(t, { ".claude/webrig.json": JSON.stringify(profile) });
  const input = { file_path: join(root, "src", "a.ts"), old_string: "export const a = 1;", new_string: "export const a = 2;" };
  assertWithinBudget(warmMedian(() => guard("write", root, "Edit", input, TIMING)));
});
