import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { createRequire } from "node:module";
import { mkdirSync, symlinkSync } from "node:fs";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { MODULES } from "../../plugins/webrig/scripts/checks/index.mjs";
import * as S1 from "../../plugins/webrig/scripts/checks/s1-contract.mjs";
import { pairedRepos } from "../../plugins/webrig/scripts/static-runner.mjs";

const { handlersOf, run, runDiff } = S1;

const ROUTER = 'import { Router } from "express";\n';
const SERVER = [
  'import express from "express";',
  'import ordersRouter from "./routes/orders";',
  "const app = express();",
  'app.use("/api", ordersRouter);',
  "export default app;",
  "",
].join("\n");
const ORDERS = [ROUTER + "const r = Router();", 'r.get("/orders/:id", h);', "export default r;", ""].join("\n");

/** A route-table contract of `{ method, path }` entries. */
const table = (...routes) => `export const routes = [\n${routes.map(([m, p]) => `  { method: "${m}", path: "${p}" },`).join("\n")}\n];\n`;

const CONTRACT = { path: "api:src/contract.ts", style: "route-table", routesExport: "routes", handlersPath: ["api:src/routes/**"] };

/** A context over one repo "api" holding the contract and api tiers, with `files` committed. */
function ctxOf(t, files, contract = {}) {
  const root = join(tempDir("wr-s1c-", t), "api");
  initRepo(root, files);
  const profile = { schemaVersion: 1, shape: "spa-api", repos: [{ id: "api", path: ".", tiers: ["contract", "api"] }],
    contract: { ...CONTRACT, ...contract } };
  const ws = openWorkspace(join(root, ".claude", "webrig.json"), profile);
  return { ws, st: scanState(ws), paired: () => true };
}

/** Contract in repo "web" (the profile's repo), handlers in sibling repo "api". */
function siblingCtx(t, webFiles, apiFiles, paired) {
  const ws = tempDir("wr-s1c-", t);
  const web = join(ws, "web");
  initRepo(web, webFiles);
  if (apiFiles !== null) initRepo(join(ws, "api"), apiFiles);
  const profile = { schemaVersion: 1, shape: "spa-api",
    repos: [{ id: "web", path: ".", tiers: ["spa", "contract"] }, { id: "api", path: "../api", tiers: ["api"] }],
    contract: { ...CONTRACT, path: "web:src/contract.ts", basePath: "/api" } };
  const w = openWorkspace(join(web, ".claude", "webrig.json"), profile);
  return { ws: w, st: scanState(w), paired };
}

/** A typescript package directory: from the repository root, or WEBRIG_TEST_TYPESCRIPT_DIR. */
function typescriptDir() {
  if (process.env.WEBRIG_TEST_TYPESCRIPT_DIR) return process.env.WEBRIG_TEST_TYPESCRIPT_DIR;
  try {
    return join(createRequire(join(process.cwd(), "package.json")).resolve("typescript/package.json"), "..");
  } catch {
    return null;
  }
}

const keys = (out) => out.handlers.map((h) => h.key).sort();
const brief = (r) => [r.status, r.file, r.line, r.reason];

test("S1 is registered with the check registry: S1.handlers, then the diff-only legacy, breaking and expand-contract parts", () => {
  assert.ok(MODULES.includes(S1));
  assert.deepEqual(S1.CHECK, { id: "S1", parts: [
    { id: "S1.handlers", tiers: ["contract", "api"], diffOnly: false },
    { id: "S1.legacy", tiers: ["contract", "api"], diffOnly: true },
    { id: "S1.breaking", tiers: ["contract", "api"], diffOnly: true },
    { id: "S1.expand-contract", tiers: ["contract", "api"], diffOnly: true },
  ] });
  assert.equal(typeof S1.runDiff, "function");
});

test("a router mounted in server.ts is found through its import; the base path is stripped and the route passes", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ORDERS,
    "src/contract.ts": table(["GET", "/orders/{id}"]),
  }, { basePath: "/api" });
  const out = handlersOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(out.handlers, [{ key: "GET /orders/:param", method: "GET", path: "/orders/:param", repo: "api", file: "src/routes/orders.ts", line: 3 }]);
  const results = run(ctx);
  assert.equal(results.length, 1, JSON.stringify(results));
  assert.equal(results[0].id, "S1.handlers");
  assert.equal(results[0].status, "PASS");
  assert.deepEqual([results[0].repo, results[0].file, results[0].line], [null, null, null]);
});

test("nested mounts join their prefixes", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": 'import express from "express";\nimport v1 from "./routes/v1";\nconst app = express();\napp.use("/api", v1);\n',
    "src/routes/v1.ts": ROUTER + 'import orders from "./orders";\nconst v1 = Router();\nv1.use("/v1", orders);\nexport default v1;\n',
    "src/routes/orders.ts": ROUTER + 'const orders = Router();\norders.get("/x", h);\nexport default orders;\n',
    "src/contract.ts": table(["GET", "/api/v1/x"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(keys(out), ["GET /api/v1/x"]);
  assert.equal(run(ctx)[0].status, "PASS");
});

test("CommonJS: require and module.exports are followed, and a router required inline is mounted", (t) => {
  const ctx = ctxOf(t, {
    "src/server.js": 'const express = require("express");\nconst orders = require("./routes/orders");\nconst app = express();\n'
      + 'app.use("/a", orders);\napp.use("/b", require("./routes/users"));\n',
    "src/routes/orders.js": 'const express = require("express");\nconst r = express.Router();\nr.post("/orders", h);\nmodule.exports = r;\n',
    "src/routes/users.js": 'const { Router } = require("express");\nconst u = new Router();\nu.delete("/users/:id", h);\nmodule.exports = u;\n',
    "src/contract.ts": table(["POST", "/a/orders"], ["DELETE", "/b/users/{id}"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(keys(out), ["DELETE /b/users/:param", "POST /a/orders"]);
});

test("handlers on app itself have no prefix, and a router created by a named export is mounted", (t) => {
  const ctx = ctxOf(t, {
    "src/routes/server.ts": 'import express from "express";\nimport { things } from "./things";\nconst app = express();\n'
      + 'app.get("/health", h);\napp.get("env");\napp.use("/t", auth(), things);\n',
    "src/routes/things.ts": 'import express from "express";\nexport const things = express.Router();\nthings.patch("/:id", h);\n',
    "src/contract.ts": table(["GET", "/health"], ["PATCH", "/t/{id}"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(keys(out), ["GET /health", "PATCH /t/:param"]);
});

test("a path built at runtime is an individual UNVERIFIED at its line", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ROUTER + 'const r = Router();\nr.get(`/a/${x}`, h);\nr.get(path, h);\nr.get(`/b`, h);\nexport default r;\n',
    "src/contract.ts": table(["GET", "/api/b"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(keys(out), ["GET /api/b"]);
  assert.deepEqual(out.unverified.map((r) => [r.status, r.file, r.line, r.reason.split(":")[0]]), [
    ["UNVERIFIED", "src/routes/orders.ts", 3, "UNVERIFIED (candidate)"],
    ["UNVERIFIED", "src/routes/orders.ts", 4, "UNVERIFIED (candidate)"],
  ]);
  assert.equal(new Set(out.unverified.map((r) => r.match)).size, 2);
  assert.ok(out.unverified.every((r) => r.id === "S1.handlers" && r.repo === "api" && typeof r.evidence === "string"));
  assert.deepEqual(run(ctx).map((r) => r.status), ["UNVERIFIED", "UNVERIFIED"]);
});

test("a mount prefix built at runtime is UNVERIFIED at the mount, and the router is not reported unmounted", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER.replace('app.use("/api", ordersRouter);', "app.use(`/${v}`, ordersRouter);"),
    "src/routes/orders.ts": ORDERS,
    "src/contract.ts": table(),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(out.handlers, []);
  assert.deepEqual(out.unverified.map((r) => [r.file, r.line, r.reason.split(":")[0]]), [["src/server.ts", 4, "UNVERIFIED (candidate)"]]);
});

test("an unmounted router is UNVERIFIED (router not mounted) at its creation site, and its handlers do not FAIL", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ORDERS,
    "src/routes/lost.ts": ROUTER + "\nconst lost = Router();\nlost.get(\"/lost\", h);\nexport default lost;\n",
    "src/contract.ts": table(["GET", "/api/orders/:id"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(keys(out), ["GET /api/orders/:param"]);
  assert.deepEqual(out.unverified.map((r) => [r.status, r.file, r.line, r.reason.split(":")[0]]),
    [["UNVERIFIED", "src/routes/lost.ts", 3, "UNVERIFIED (router not mounted)"]]);
  const results = run(ctx);
  assert.equal(results.filter((r) => r.status === "FAIL").length, 0, JSON.stringify(results));
  assert.equal(results.filter((r) => r.status === "PASS").length, 0);
});

test("a router mounted twice yields both paths", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER.replace('app.use("/api", ordersRouter);', 'app.use("/a", ordersRouter);\napp.use("/b/", ordersRouter);'),
    "src/routes/orders.ts": ROUTER + 'const r = Router();\nr.get("/x", h);\nexport default r;\n',
    "src/contract.ts": table(["GET", "/a/x"], ["GET", "/b/x"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(keys(out), ["GET /a/x", "GET /b/x"]);
  assert.equal(run(ctx)[0].status, "PASS");
});

test("all satisfies every method on its path", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ROUTER + 'const r = Router();\nr.all("/h", h);\nexport default r;\n',
    "src/contract.ts": table(["GET", "/h"], ["POST", "/h"]),
  }, { basePath: "/api" });
  assert.deepEqual(keys(handlersOf(ctx)), ["ALL /h"]);
  const results = run(ctx);
  assert.deepEqual(results.map((r) => r.status), ["PASS"]);
});

test("a route with no handler FAILs at the route; a handler with no route FAILs at the handler", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ROUTER + 'const r = Router();\nr.get("/orders/:id", h);\nr.post("/orders/:id", h);\nexport default r;\n',
    "src/contract.ts": table(["GET", "/orders/{id}"], ["DELETE", "/orders/{id}"]),
  }, { basePath: "/api" });
  const results = run(ctx);
  assert.deepEqual(results.map(brief), [
    ["FAIL", "src/contract.ts", 3, "Route DELETE /orders/:param in the contract has no handler; add the handler or remove the route."],
    ["FAIL", "src/routes/orders.ts", 4, "Handler POST /orders/:param has no route in the contract; add the route or remove the handler."],
  ]);
  assert.deepEqual(results.map((r) => [r.repo, r.match]), [["api", "DELETE /orders/:param"], ["api", "POST /orders/:param"]]);
  assert.match(results[1].evidence, /r\.post/);
});

test("a base path with a :param segment matches any one segment; a handler outside it is compared unstripped", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER.replace('app.use("/api", ordersRouter);', 'app.use("/api/v2", ordersRouter);\napp.get("/health", h);'),
    "src/routes/orders.ts": ORDERS,
    "src/contract.ts": table(["GET", "/orders/{id}"], ["GET", "/health"]),
  }, { basePath: "/api/{version}", handlersPath: ["api:src/**"] });
  assert.deepEqual(keys(handlersOf(ctx)), ["GET /health", "GET /orders/:param"]);
  assert.equal(run(ctx)[0].status, "PASS");
});

test("a handler file whose reading stops early keeps the handlers found and adds one UNVERIFIED (candidate)", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ORDERS + "f(".repeat(2e4) + ")".repeat(2e4) + "\n",
    "src/contract.ts": table(["GET", "/api/orders/{id}"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(keys(out), ["GET /api/orders/:param"]);
  assert.deepEqual(out.unverified.map((r) => [r.file, r.line, r.reason.split(":")[0]]), [["src/routes/orders.ts", null, "UNVERIFIED (candidate)"]]);
});

test("without contract.handlersPath, one UNVERIFIED (needs spec) and no route FAILs", (t) => {
  const ctx = ctxOf(t, { "src/server.ts": SERVER, "src/routes/orders.ts": ORDERS, "src/contract.ts": table(["GET", "/x"]) },
    { handlersPath: null });
  const results = run(ctx);
  assert.deepEqual(results.map((r) => [r.status, r.file, r.reason.split(":")[0]]), [["UNVERIFIED", null, "UNVERIFIED (needs spec)"]]);
});

test("without readable contract routes, handlers do not FAIL", (t) => {
  const ctx = ctxOf(t, { "src/server.ts": SERVER, "src/routes/orders.ts": ORDERS }, { path: "api:docs/none.json" });
  const results = run(ctx);
  assert.deepEqual(results.map((r) => [r.status, r.reason.split(":")[0]]), [["UNVERIFIED", "UNVERIFIED (needs spec)"]]);
});

test("unpaired sibling: a route with no handler is UNVERIFIED (sibling not paired), not FAIL", (t) => {
  const web = { "src/contract.ts": table(["GET", "/orders/{id}"], ["POST", "/orders"]) };
  const api = { "src/server.ts": SERVER, "src/routes/orders.ts": ORDERS };
  const unpaired = run(siblingCtx(t, web, api, (id) => id !== "api"));
  assert.deepEqual(unpaired.map((r) => [r.status, r.repo, r.file, r.line, r.match]),
    [["UNVERIFIED", "web", "src/contract.ts", 3, "POST /orders"]]);
  assert.match(unpaired[0].reason, /^UNVERIFIED \(sibling not paired\): .*--ref api=<branch>/);
  const paired = run(siblingCtx(t, web, api, () => true));
  assert.deepEqual(paired.map(brief), [["FAIL", "src/contract.ts", 3, "Route POST /orders in the contract has no handler; add the handler or remove the route."]]);
});

test("unpaired contract repo: a handler with no route is UNVERIFIED (sibling not paired), not FAIL", (t) => {
  const web = { "src/contract.ts": table() };
  const api = { "src/server.ts": SERVER, "src/routes/orders.ts": ORDERS };
  const results = run(siblingCtx(t, web, api, (id) => id !== "web"));
  assert.deepEqual(results.map((r) => [r.status, r.repo, r.file, r.line, r.match]),
    [["UNVERIFIED", "api", "src/routes/orders.ts", 3, "GET /orders/:param"]]);
  assert.match(results[0].reason, /^UNVERIFIED \(sibling not paired\): .*--ref web=<branch>/);
});

test("with TypeScript the handlers and results are the same", { skip: typescriptDir() ? false : "typescript is not installed" }, (t) => {
  const files = {
    ".gitignore": "node_modules/\n",
    "src/server.ts": 'import express from "express";\nimport v1 from "./routes/v1";\nconst app = express();\napp.use("/api", v1);\n'
      + 'app.use(`/${v}`, v1);\nconst legacy = require("./routes/legacy");\napp.use("/old", legacy);\n',
    "src/routes/v1.ts": ROUTER + 'import orders from "./orders";\nconst v1 = Router();\nv1.use("/v1", orders);\nv1.all("/h", h);\nexport default v1;\n',
    "src/routes/orders.ts": ROUTER + 'const orders = Router();\norders.get("/x/:id", h);\norders.get(`/y/${z}`, h);\nexport default orders;\n',
    "src/routes/legacy.js": 'const express = require("express");\nconst r = express.Router();\nr.put("/z", h);\nmodule.exports = r;\n',
    "src/routes/lost.ts": ROUTER + 'const lost = Router();\nlost.get("/lost", h);\n',
    "src/contract.ts": table(["GET", "/api/v1/x/{id}"], ["DELETE", "/api/none"]),
  };
  const plain = ctxOf(t, files);
  const typed = ctxOf(t, files);
  const root = typed.ws.repos[0].root;
  mkdirSync(join(root, "node_modules"), { recursive: true });
  symlinkSync(typescriptDir(), join(root, "node_modules", "typescript"), "junction");
  const withTs = { ...typed, st: scanState(typed.ws) };
  assert.ok(withTs.st.tsFor(withTs.st.repos[0]), "typescript loads from the repo");
  const a = run(plain);
  assert.deepEqual(run(withTs), a);
  assert.deepEqual(a.map((r) => [r.status, r.file, r.line, r.reason]), [
    ["UNVERIFIED", "src/routes/orders.ts", 4, a[0].reason],
    ["UNVERIFIED", "src/server.ts", 5, a[1].reason],
    ["UNVERIFIED", "src/routes/lost.ts", 2, a[2].reason],
    // The runtime handler path at src/routes/orders.ts:4 and the runtime prefix at src/server.ts:5
    // could hide its handler, so the route is not FAILed; the first in file order is named.
    ["UNVERIFIED", "src/contract.ts", 3, "UNVERIFIED (candidate): no handler was found for route DELETE /api/none in the contract, but the path of "
      + "the get handler at src/routes/orders.ts:4 is built at runtime (and 1 more such place), so its handler may be missed; "
      + "write that path as a string literal, or add the handler."],
    ["FAIL", "src/routes/legacy.js", 3, "Handler PUT /old/z has no route in the contract; add the route or remove the handler."],
    ["FAIL", "src/routes/v1.ts", 5, "Handler ALL /api/h has no route in the contract; add the route or remove the handler."],
  ]);
  assert.deepEqual(a.slice(0, 3).map((r) => r.reason.split(":")[0]),
    ["UNVERIFIED (candidate)", "UNVERIFIED (candidate)", "UNVERIFIED (router not mounted)"]);
});

test("a sibling api repo that is not checked out is unpaired: a route with no handler is UNVERIFIED (sibling not paired)", (t) => {
  const ctx = siblingCtx(t, { "src/contract.ts": table(["GET", "/orders/{id}"]) }, null, null);
  assert.equal(ctx.ws.repos.find((r) => r.id === "api").exists, false);
  ctx.paired = pairedRepos(ctx.ws, "web", {});
  assert.equal(ctx.paired("api"), false);
  assert.equal(pairedRepos(ctx.ws, "web", { api: "paired" })("api"), false, "--ref does not pair a repo that is not checked out");
  assert.equal(ctx.paired("web"), true);
  const results = run(ctx);
  assert.deepEqual(results.map((r) => [r.status, r.repo, r.file, r.line, r.match]), [["UNVERIFIED", "web", "src/contract.ts", 2, "GET /orders/:param"]]);
  assert.equal(results[0].reason, "UNVERIFIED (sibling not paired): route GET /orders/:param in the contract has no handler, and repo api is not checked out; "
    + "check it out or pass --ref api=<branch> with the branch that adds the handler.");
});

test("middleware before a router in use() with no path mounts the router at the parent's path", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": 'import express from "express";\nimport cors from "cors";\nimport auth from "./auth";\nimport a from "./routes/a";\n'
      + 'import b from "./routes/b";\nimport c from "./routes/c";\nconst app = express();\n'
      + "app.use(cors(), a);\napp.use(auth, b);\napp.use((req, res, next) => next(), c);\n",
    "src/auth.ts": "export default function auth(req, res, next) { next(); }\n",
    "src/routes/a.ts": ROUTER + 'const a = Router();\na.get("/x", h);\nexport default a;\n',
    "src/routes/b.ts": ROUTER + 'const b = Router();\nb.get("/y", h);\nexport default b;\n',
    "src/routes/c.ts": ROUTER + 'const c = Router();\nc.get("/z", h);\nexport default c;\n',
    "src/contract.ts": table(["GET", "/x"], ["GET", "/y"], ["GET", "/z"]),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(keys(out), ["GET /x", "GET /y", "GET /z"]);
  assert.deepEqual(run(ctx).map((r) => r.status), ["PASS"]);
});

test("a path-position value built at runtime is a runtime prefix: a local string constant, a concatenation, a template", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": 'import express from "express";\nimport r from "./routes/orders";\nconst app = express();\nconst PREFIX = "/v";\n'
      + 'app.use(PREFIX, r);\napp.use("/a" + v, r);\napp.use(`/b/${v}`, r);\n',
    "src/routes/orders.ts": ORDERS,
    "src/contract.ts": table(),
  });
  const out = handlersOf(ctx);
  assert.deepEqual(out.handlers, []);
  assert.deepEqual(out.unverified.map((r) => [r.file, r.line, r.reason.split(":")[0]]), [
    ["src/server.ts", 5, "UNVERIFIED (candidate)"],
    ["src/server.ts", 6, "UNVERIFIED (candidate)"],
    ["src/server.ts", 7, "UNVERIFIED (candidate)"],
  ]);
});

test("a mount cycle ends, and gives the same prefixes in either source order", (t) => {
  const mountsA = 'app.use("/p1", r1);\napp.use("/p2", r2);\nr2.use("/r1", r1);\nr1.use("/r2", r2);\n';
  const mountsB = 'r1.use("/r2", r2);\nr2.use("/r1", r1);\napp.use("/p2", r2);\napp.use("/p1", r1);\n';
  for (const mounts of [mountsA, mountsB]) {
    const ctx = ctxOf(t, {
      "src/routes/server.ts": 'import express from "express";\n' + ROUTER + "const app = express();\nconst r1 = Router();\nconst r2 = Router();\n"
        + 'r1.get("/a", h);\nr2.get("/b", h);\n' + mounts,
      "src/contract.ts": table(["GET", "/p1/a"], ["GET", "/p2/r1/a"], ["GET", "/p2/b"], ["GET", "/p1/r2/b"]),
    });
    assert.deepEqual(keys(handlersOf(ctx)), ["GET /p1/a", "GET /p1/r2/b", "GET /p2/b", "GET /p2/r1/a"], mounts);
    assert.deepEqual(run(ctx).map((r) => r.status), ["PASS"], mounts);
  }
});

test("a partial mount file is UNVERIFIED (candidate); a route with no handler is then UNVERIFIED (candidate), not FAIL", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER + "f(".repeat(2e4) + ")".repeat(2e4) + "\n",
    "src/routes/orders.ts": ROUTER + 'const r = Router();\nr.get("/orders/:id", h);\nr.post("/extra", h);\nexport default r;\n',
    "src/contract.ts": table(["GET", "/orders/{id}"], ["DELETE", "/orders/{id}"]),
  }, { basePath: "/api" });
  const results = run(ctx);
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.reason]), [
    ["UNVERIFIED", "src/server.ts", null, "UNVERIFIED (candidate): reading this file stopped early, so handlers or use() mounts after that point may be missing; reduce the nesting depth of the file."],
    ["UNVERIFIED", "src/contract.ts", 3, "UNVERIFIED (candidate): no handler was found for route DELETE /orders/:param in the contract, but reading src/server.ts "
      + "stopped early, so its handler may be missed; reduce the nesting depth of that file, or add the handler."],
    ["FAIL", "src/routes/orders.ts", 4, "Handler POST /extra has no route in the contract; add the route or remove the handler."],
  ]);
});

test("a runtime use() prefix makes a route with no handler UNVERIFIED (candidate) naming the mount; a matched route stays matched", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER + "app.use(`/${v}`, ordersRouter);\n",
    "src/routes/orders.ts": ORDERS,
    "src/contract.ts": table(["GET", "/api/orders/{id}"], ["GET", "/other"]),
  });
  const results = run(ctx);
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match]), [
    ["UNVERIFIED", "src/server.ts", 6, "use(/${…})"],
    ["UNVERIFIED", "src/contract.ts", 3, "GET /other"],
  ]);
  assert.match(results[1].reason, /^UNVERIFIED \(candidate\): no handler was found for route GET \/other in the contract, but the use\(\) prefix at src\/server\.ts:6 is built at runtime/);
});

test("a handler path that is not a literal makes a route with no handler UNVERIFIED (candidate) naming it; a matched route stays matched", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ROUTER + 'const r = Router();\nr.get("/orders/:id", h);\nr.get(PATHS.users, h);\nexport default r;\n',
    "src/contract.ts": table(["GET", "/api/orders/{id}"], ["GET", "/api/users"]),
  });
  const results = run(ctx);
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match]), [
    ["UNVERIFIED", "src/routes/orders.ts", 4, "GET PATHS.users"],
    ["UNVERIFIED", "src/contract.ts", 3, "GET /api/users"],
  ]);
  assert.equal(results[1].reason, "UNVERIFIED (candidate): no handler was found for route GET /api/users in the contract, but the path of the get handler "
    + "at src/routes/orders.ts:4 is built at runtime, so its handler may be missed; write that path as a string literal, or add the handler.");
});

test("a contract entry that cannot be read makes a handler with no route UNVERIFIED (candidate) naming it; a matched handler stays matched", (t) => {
  const ctx = ctxOf(t, {
    "src/server.ts": SERVER,
    "src/routes/orders.ts": ROUTER + 'const r = Router();\nr.get("/orders/:id", h);\nr.post("/extra", h);\nexport default r;\n',
    "src/contract.ts": 'export const routes = [\n  { method: "GET", path: "/api/orders/{id}" },\n  { method: "GET", path: `${BASE}/users` },\n];\n',
  });
  const results = run(ctx);
  assert.deepEqual(results.map((r) => [r.status, r.file, r.line, r.match]), [
    ["UNVERIFIED", "src/contract.ts", 3, "{ method, path }"],
    ["UNVERIFIED", "src/routes/orders.ts", 4, "POST /api/extra"],
  ]);
  assert.equal(results[1].reason, "UNVERIFIED (candidate): handler POST /api/extra has no route in the contract, but the contract entry at "
    + "src/contract.ts:3 cannot be read, so its route may be missed; make that entry readable, or add the route.");
});

// ---------------------------------------------------------------- diff-only parts

/** A context over one repo "api" holding the contract and api tiers, with the profile keys in `extra` (contract merged). */
function diffCtx(t, files, extra = {}) {
  const root = join(tempDir("wr-s1d-", t), "api");
  initRepo(root, files);
  const { contract = {}, ...rest } = extra;
  const profile = { schemaVersion: 1, shape: "spa-api", repos: [{ id: "api", path: ".", tiers: ["contract", "api"] }],
    contract: { ...CONTRACT, ...contract }, ...rest };
  const ws = openWorkspace(join(root, ".claude", "webrig.json"), profile);
  return { ws, st: scanState(ws), paired: () => true };
}

/** A diff with `changed` as { repoId: { file: lines[] | null } } and `renames` as { repoId: { base: head } }. */
function diffOf(changed = {}, renames = {}) {
  const map = (o, f) => new Map(Object.entries(o).map(([k, v]) => [k, new Map(Object.entries(v).map(([a, b]) => [a, f(b)]))]));
  return { changed: map(changed, (v) => (v === null ? null : new Set(v))), renames: map(renames, (v) => v) };
}

const CONTRACT_CHANGED = { api: { "src/contract.ts": [2] } };
const row = (r) => [r.id, r.status, r.repo, r.file, r.line, r.evidence, r.match];

/** An OpenAPI document with GET /users and a User schema whose status property has `values` as its enum. */
const openapi = (values) => JSON.stringify({ openapi: "3.0.0", paths: { "/users": { get: {} } },
  components: { schemas: { User: { properties: { id: { type: "string" }, status: { type: "string", enum: values } } } } } }, null, 2);
const OPENAPI = { path: "api:openapi.json", style: "openapi" };

test("runDiff: a route at the base and absent at the head is one S1.breaking at the contract file, and no expand-contract", (t) => {
  const base = diffCtx(t, { "src/contract.ts": table(["GET", "/a"], ["GET", "/b"]) });
  const head = diffCtx(t, { "src/contract.ts": table(["GET", "/a"]) });
  const results = runDiff(head, base, diffOf(CONTRACT_CHANGED));
  assert.deepEqual(results.map(row), [["S1.breaking", "UNVERIFIED", "api", "src/contract.ts", null, "GET /b", "GET /b"]]);
  assert.equal(results[0].reason, "UNVERIFIED (needs spec): this change removes contract route GET /b; a spec must say the removal is intended and how clients migrate.");
});

test("runDiff: a route renamed (removed with a route added) is S1.breaking and S1.expand-contract", (t) => {
  const base = diffCtx(t, { "src/contract.ts": table(["GET", "/a"], ["GET", "/b"]) });
  const head = diffCtx(t, { "src/contract.ts": table(["GET", "/a"], ["GET", "/b2"]) });
  const results = runDiff(head, base, diffOf(CONTRACT_CHANGED));
  assert.deepEqual(results.map(row), [
    ["S1.breaking", "UNVERIFIED", "api", "src/contract.ts", null, "GET /b", "GET /b"],
    ["S1.expand-contract", "UNVERIFIED", "api", "src/contract.ts", null, "GET /b", "GET /b"],
  ]);
  assert.equal(results[1].reason, "UNVERIFIED (needs spec): this change removes contract route GET /b and adds a candidate replacement in the same change; "
    + "a spec must say how the expand and contract steps are sequenced, or why no old client can exist.");
});

test("runDiff: unchanged routes, a route only added, and a path written another way give nothing", (t) => {
  const base = diffCtx(t, { "src/contract.ts": table(["GET", "/a/{id}"]) });
  const head = diffCtx(t, { "src/contract.ts": table(["get", "/a/:id/"], ["POST", "/a"]) });
  assert.deepEqual(runDiff(head, base, diffOf(CONTRACT_CHANGED)), []);
});

test("runDiff: under openapi a removed enum value is S1.breaking; a value added to the same schema makes it S1.expand-contract too", (t) => {
  const base = diffCtx(t, { "openapi.json": openapi(["open", "closed"]) }, { contract: OPENAPI });
  const removed = runDiff(diffCtx(t, { "openapi.json": openapi(["open"]) }, { contract: OPENAPI }), base, diffOf());
  assert.deepEqual(removed.map(row), [["S1.breaking", "UNVERIFIED", "api", "openapi.json", null, "User.status=closed", "User.status=closed"]]);
  assert.equal(removed[0].reason, "UNVERIFIED (needs spec): this change removes enum value User.status=closed; a spec must say the removal is intended and how clients migrate.");
  const replaced = runDiff(diffCtx(t, { "openapi.json": openapi(["open", "archived"]) }, { contract: OPENAPI }), base, diffOf());
  assert.deepEqual(replaced.map((r) => [r.id, r.match]), [["S1.breaking", "User.status=closed"], ["S1.expand-contract", "User.status=closed"]]);
});

test("runDiff: under openapi a removed property is S1.breaking with its values; a property added to any schema makes each S1.expand-contract too", (t) => {
  const doc = (user, order) => JSON.stringify({ openapi: "3.0.0", paths: { "/users": { get: {} } },
    components: { schemas: { User: { properties: user }, Order: { properties: order } } } });
  const base = diffCtx(t, { "openapi.json": doc({ id: {}, status: { enum: ["open"] } }, { id: {} }) }, { contract: OPENAPI });
  const removed = runDiff(diffCtx(t, { "openapi.json": doc({ id: {} }, { id: {} }) }, { contract: OPENAPI }), base, diffOf());
  assert.deepEqual(removed.map((r) => [r.id, r.match]), [["S1.breaking", "User.status"], ["S1.breaking", "User.status=open"]]);
  assert.match(removed[0].reason, /^UNVERIFIED \(needs spec\): this change removes schema property User\.status; /);
  const elsewhere = runDiff(diffCtx(t, { "openapi.json": doc({ id: {} }, { id: {}, total: {} }) }, { contract: OPENAPI }), base, diffOf());
  assert.deepEqual(elsewhere.map((r) => [r.id, r.match]), [
    ["S1.breaking", "User.status"], ["S1.breaking", "User.status=open"],
    ["S1.expand-contract", "User.status"], ["S1.expand-contract", "User.status=open"],
  ]);
});

/** An OpenAPI document with a GET on each of `paths` and a User schema whose status property has `values` as its enum. */
const openapiPaths = (values, paths) => JSON.stringify({ openapi: "3.0.0", paths: Object.fromEntries(paths.map((p) => [p, { get: {} }])),
  components: { schemas: { User: { properties: { status: { enum: values } } } } } });

test("runDiff: under openapi a route added in the same change makes a removed enum value S1.expand-contract", (t) => {
  const base = diffCtx(t, { "openapi.json": openapiPaths(["open", "closed"], ["/users"]) }, { contract: OPENAPI });
  const head = diffCtx(t, { "openapi.json": openapiPaths(["open"], ["/users", "/users/archive"]) }, { contract: OPENAPI });
  assert.deepEqual(runDiff(head, base, diffOf()).map((r) => [r.id, r.match]),
    [["S1.breaking", "User.status=closed"], ["S1.expand-contract", "User.status=closed"]]);
});

test("runDiff: a route removed while only an enum value is added is S1.expand-contract too", (t) => {
  const base = diffCtx(t, { "openapi.json": openapiPaths(["open"], ["/users", "/old"]) }, { contract: OPENAPI });
  const head = diffCtx(t, { "openapi.json": openapiPaths(["open", "archived"], ["/users"]) }, { contract: OPENAPI });
  assert.deepEqual(runDiff(head, base, diffOf()).map((r) => [r.id, r.match]),
    [["S1.breaking", "GET /old"], ["S1.expand-contract", "GET /old"]]);
});

test("runDiff: the contract file renamed at the head locates removals at the head path", (t) => {
  const base = diffCtx(t, { "src/contract.ts": table(["GET", "/a"], ["GET", "/b"]) });
  const head = diffCtx(t, { "src/api/contract.ts": table(["GET", "/a"]) }, { contract: { path: "api:src/api/contract.ts" } });
  const results = runDiff(head, base, diffOf({}, { api: { "src/contract.ts": "src/api/contract.ts" } }));
  assert.deepEqual(results.map(row), [["S1.breaking", "UNVERIFIED", "api", "src/api/contract.ts", null, "GET /b", "GET /b"]]);
});

test("runDiff: a base contract that cannot be read passes its UNVERIFIED through once as S1.breaking; an unreadable head gives nothing", (t) => {
  const good = diffCtx(t, { "src/contract.ts": table(["GET", "/a"]) });
  const bad = diffCtx(t, { "src/contract.ts": "export const other = 1;\n" });
  const results = runDiff(good, bad, diffOf(CONTRACT_CHANGED));
  assert.deepEqual(results.map((r) => [r.id, r.status, r.file, r.line, r.match]), [["S1.breaking", "UNVERIFIED", null, null, "contract.routesExport"]]);
  assert.equal(results[0].reason, "UNVERIFIED (needs spec): at the base, no file under contract.path exports routes, so no contract route is read; check contract.routesExport and contract.path.");
  assert.deepEqual(runDiff(bad, good, diffOf(CONTRACT_CHANGED)), []);
});

test("runDiff: a changed file under a legacy path whose status is not removed is S1.legacy at its first changed line", (t) => {
  const files = { "src/contract.ts": table(["GET", "/a"]), "src/legacy/x.ts": "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n" };
  const legacy = (status) => ({ legacy: [{ id: "contoso-old-routes", paths: ["api:src/legacy/**"], status }] });
  const base = diffCtx(t, files, legacy("migrating"));
  const head = diffCtx(t, files, legacy("migrating"));
  const diff = diffOf({ api: { "src/legacy/x.ts": [3, 2], "src/other.ts": [1] } });
  const results = runDiff(head, base, diff);
  assert.deepEqual(results.map(row), [["S1.legacy", "UNVERIFIED", "api", "src/legacy/x.ts", 2, "export const b = 2;", "contoso-old-routes src/legacy/x.ts"]]);
  assert.equal(results[0].reason, "UNVERIFIED (needs spec): this change edits legacy surface contoso-old-routes; a spec must say the legacy route may change.");
  assert.deepEqual(runDiff(diffCtx(t, files, legacy("removed")), base, diff), []);
  // A file that is wholly new is located at its first line.
  assert.deepEqual(runDiff(head, base, diffOf({ api: { "src/legacy/x.ts": null } })).map((r) => r.line), [1]);
});

test("runDiff: a legacy file at the base, deleted at the head and not renamed, is S1.legacy with line null", (t) => {
  const legacy = { legacy: [{ id: "contoso-old-routes", paths: ["api:src/legacy/**"], status: "migrating" }] };
  const contract = { "src/contract.ts": table(["GET", "/a"]) };
  const base = diffCtx(t, { ...contract, "src/legacy/x.ts": "export const a = 1;\n", "src/legacy/y.ts": "export const y = 1;\n" }, legacy);
  const head = diffCtx(t, { ...contract, "src/legacy/kept.ts": "export const y = 1;\n" }, legacy);
  const results = runDiff(head, base, diffOf({}, { api: { "src/legacy/y.ts": "src/legacy/kept.ts" } }));
  assert.deepEqual(results.map(row), [["S1.legacy", "UNVERIFIED", "api", "src/legacy/x.ts", null, null, "contoso-old-routes src/legacy/x.ts"]]);
  assert.equal(results[0].reason, "UNVERIFIED (needs spec): this change edits legacy surface contoso-old-routes; a spec must say the legacy route may change.");
  const removed = { legacy: [{ ...legacy.legacy[0], status: "removed" }] };
  assert.deepEqual(runDiff(diffCtx(t, contract, removed), base, diffOf()), []);
});

test("runDiff: a change that introduces the contract (no contract file at the base) gives no S1.breaking", (t) => {
  const base = diffCtx(t, { "src/other.ts": "export const a = 1;\n" });
  const head = diffCtx(t, { "src/contract.ts": table(["GET", "/a"]) });
  assert.deepEqual(runDiff(head, base, diffOf({ api: { "src/contract.ts": null } })), []);
  const openBase = diffCtx(t, { "README.md": "Contoso\n" }, { contract: OPENAPI });
  const openHead = diffCtx(t, { "openapi.json": openapi(["open"]) }, { contract: OPENAPI });
  assert.deepEqual(runDiff(openHead, openBase, diffOf()), []);
});
