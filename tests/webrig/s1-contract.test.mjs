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

const { handlersOf, run } = S1;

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

test("S1 is registered with the check registry and declares S1.handlers only", () => {
  assert.ok(MODULES.includes(S1));
  assert.deepEqual(S1.CHECK, { id: "S1", parts: [{ id: "S1.handlers", tiers: ["contract", "api"], diffOnly: false }] });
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
    // The runtime prefix at src/server.ts:5 could hide its handler, so the route is not FAILed.
    ["UNVERIFIED", "src/contract.ts", 3, "UNVERIFIED (candidate): no handler was found for route DELETE /api/none in the contract, but the use() prefix "
      + "at src/server.ts:5 is built at runtime, so its handler may be missed; write that prefix as a string literal, or add the handler."],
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
