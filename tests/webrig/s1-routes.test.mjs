import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tempDir, initRepo } from "./helpers.mjs";
import { openWorkspace } from "../../plugins/webrig/scripts/lib/profile.mjs";
import { scanState } from "../../plugins/webrig/scripts/lib/scan-state.mjs";
import { normalisePath, normaliseMethod, routesOf } from "../../plugins/webrig/scripts/checks/s1-routes.mjs";

/** A context over one repo "web" holding the contract and api tiers, with `files` committed and `contract` profiled. */
function ctxOf(t, files, contract) {
  const root = join(tempDir("wr-s1r-", t), "web");
  initRepo(root, files);
  const profile = { schemaVersion: 1, shape: "spa-api", repos: [{ id: "web", path: ".", tiers: ["contract", "api"] }], contract };
  const ws = openWorkspace(join(root, ".claude", "webrig.json"), profile);
  return { ws, st: scanState(ws), paired: () => true };
}

const keys = (out) => out.routes.map((r) => r.key);

const OPENAPI = {
  openapi: "3.0.3",
  servers: [{ url: "https://x.test/api" }],
  paths: {
    "/users/{id}": {
      parameters: [{ name: "id", in: "path" }],
      summary: "One user",
      "x-owner": "Contoso",
      get: { responses: {} },
      delete: { responses: {} },
    },
  },
  components: {
    schemas: {
      User: { type: "object", properties: { name: { type: "string" }, status: { type: "string", enum: ["open", "closed"] } } },
    },
  },
};

const OPENAPI_YAML = [
  "openapi: 3.0.3",
  "servers:",
  "  - url: https://x.test/api",
  "paths:",
  "  /users/{id}:",
  "    parameters:",
  "      - name: id",
  "        in: path",
  "    summary: One user",
  "    get:",
  "      responses: {}",
  "    delete:",
  "      responses: {}",
  "components:",
  "  schemas:",
  "    User:",
  "      type: object",
  "      properties:",
  "        name:",
  "          type: string",
  "        status:",
  "          type: string",
  "          enum: [open, closed]",
  "",
].join("\n");

test("normalisePath: {name} and :name become :param, trailing / dropped, // collapsed, case kept", () => {
  assert.equal(normalisePath("/users/{id}"), "/users/:param");
  assert.equal(normalisePath("/users/:userId/Orders/"), "/users/:param/Orders");
  assert.equal(normalisePath("/a//b///c/"), "/a/b/c");
  assert.equal(normalisePath("/"), "/");
  assert.equal(normalisePath("//"), "/");
  assert.equal(normalisePath("/users/:param"), "/users/:param");
  assert.equal(normalisePath(""), "");
});

test("normalisePath: {name} and :name become :param only as whole segments; a query string is stripped", () => {
  assert.equal(normalisePath("/v1/things:batchGet"), "/v1/things:batchGet");
  assert.equal(normalisePath("/users/:id.json"), "/users/:id.json");
  assert.equal(normalisePath("/files/{name}.txt"), "/files/{name}.txt");
  assert.equal(normalisePath("/users/{id}/orders/:orderId"), "/users/:param/orders/:param");
  assert.equal(normalisePath("/search?q=1&page=2"), "/search");
  assert.equal(normalisePath("/users/{id}/?expand=true"), "/users/:param");
});

test("normaliseMethod upper-cases", () => {
  assert.equal(normaliseMethod("post"), "POST");
  assert.equal(normaliseMethod("Delete"), "DELETE");
});

test("openapi JSON: one route per method key, basePath from servers[0].url, schema properties and enum values", (t) => {
  const ctx = ctxOf(t, { "docs/openapi.json": JSON.stringify(OPENAPI, null, 2) + "\n" }, { path: "web:docs/openapi.json", style: "openapi" });
  const out = routesOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(keys(out), ["GET /users/:param", "DELETE /users/:param"]);
  const get = out.routes[0];
  assert.equal(get.method, "GET");
  assert.equal(get.path, "/users/:param");
  assert.equal(get.raw, "/users/{id}");
  assert.equal(get.repo, "web");
  assert.equal(get.file, "docs/openapi.json");
  assert.equal(get.line, 18, "the line of the get key");
  assert.equal(out.basePath, "/api");
  assert.ok(out.schema.has("User.name"));
  assert.ok(out.schema.has("User.status"));
  assert.ok(out.schema.has("User.status=closed"));
  assert.ok(out.schema.has("User.status=open"));
  assert.equal(out.schema.size, 4);
});

test("openapi YAML through a folder ref gives the same routes, lines and schema", (t) => {
  const ctx = ctxOf(t, { "docs/openapi.yaml": OPENAPI_YAML }, { path: "web:docs", style: "openapi" });
  const out = routesOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(keys(out), ["GET /users/:param", "DELETE /users/:param"]);
  assert.deepEqual(out.routes.map((r) => [r.file, r.line, r.raw]), [["docs/openapi.yaml", 10, "/users/{id}"], ["docs/openapi.yaml", 12, "/users/{id}"]]);
  assert.equal(out.basePath, "/api");
  assert.ok(out.schema.has("User.status=closed"));
});

test("openapi YAML with an anchor gives one UNVERIFIED naming the line and no routes", (t) => {
  const text = OPENAPI_YAML.replace("    get:\n", "    get: &op\n");
  const ctx = ctxOf(t, { "docs/openapi.yml": text }, { path: "web:docs/openapi.yml", style: "openapi" });
  const out = routesOf(ctx);
  assert.deepEqual(out.routes, []);
  assert.equal(out.schema, null);
  assert.equal(out.unverified.length, 1);
  const u = out.unverified[0];
  assert.equal(u.id, "S1.handlers");
  assert.equal(u.status, "UNVERIFIED");
  assert.ok(u.reason.startsWith("UNVERIFIED (candidate)"), u.reason);
  assert.match(u.reason, /line 10/);
  assert.deepEqual([u.repo, u.file, u.line], ["web", "docs/openapi.yml", 10]);
  assert.equal(typeof u.match, "string");
});

test("openapi basePath: contract.basePath wins; a relative server URL and a host-only URL", (t) => {
  const doc = (url) => JSON.stringify({ openapi: "3.0.3", servers: [{ url }], paths: {} });
  const one = (files, contract) => routesOf(ctxOf(t, files, { style: "openapi", path: "web:openapi.json", ...contract }));
  assert.equal(one({ "openapi.json": doc("https://x.test/api") }, { basePath: "/v2/" }).basePath, "/v2");
  assert.equal(one({ "openapi.json": doc("https://x.test/api") }, { basePath: "" }).basePath, "", "an empty basePath is set, not null");
  assert.equal(one({ "openapi.json": doc("/api//v1/") }, {}).basePath, "/api/v1");
  assert.equal(one({ "openapi.json": doc("https://x.test") }, {}).basePath, "");
  assert.equal(one({ "openapi.json": doc("https://x.test/") }, {}).basePath, "");
  assert.equal(one({ "openapi.json": JSON.stringify({ openapi: "3.0.3", paths: {} }) }, {}).basePath, "");
});

test("openapi JSON that does not parse gives one UNVERIFIED (candidate) and no routes", (t) => {
  const ctx = ctxOf(t, { "openapi.json": "{\n  \"paths\": {\n    \"/a\": \n}\n" }, { path: "web:openapi.json", style: "openapi" });
  const out = routesOf(ctx);
  assert.deepEqual(out.routes, []);
  assert.equal(out.unverified.length, 1);
  assert.ok(out.unverified[0].reason.startsWith("UNVERIFIED (candidate)"), out.unverified[0].reason);
  assert.equal(out.unverified[0].file, "openapi.json");
});

test("route-calls: an object literal gives a route; any other argument is an UNVERIFIED at its line", (t) => {
  const src = [
    'import { defineRoute } from "./define";',
    'export const createOrder = defineRoute({ method: "post", path: "/orders/{id}/" });',
    "export const other = defineRoute(spec);",
    'export const dyn = defineRoute({ method: "get", path: base + "/x" });',
    "",
  ].join("\n");
  const ctx = ctxOf(t, { "src/contract/orders.ts": src, "src/contract/define.ts": "export function defineRoute(x) { return x; }\n" },
    { path: "web:src/contract", style: "route-calls", routeFunction: "defineRoute" });
  const out = routesOf(ctx);
  assert.deepEqual(keys(out), ["POST /orders/:param"]);
  assert.deepEqual([out.routes[0].file, out.routes[0].line, out.routes[0].raw], ["src/contract/orders.ts", 2, "/orders/{id}/"]);
  assert.equal(out.schema, null);
  assert.equal(out.basePath, "");
  assert.deepEqual(out.unverified.map((u) => [u.id, u.file, u.line]), [["S1.handlers", "src/contract/orders.ts", 3], ["S1.handlers", "src/contract/orders.ts", 4]]);
  for (const u of out.unverified) assert.ok(u.reason.startsWith("UNVERIFIED (candidate)"), u.reason);
  assert.equal(out.unverified[0].match, "defineRoute(spec)");
});

test("route-table: an array entry with literals is a route, any other entry an UNVERIFIED", (t) => {
  const src = 'export const routes = [{ method: "GET", path: "/a" }, makeRoute()];\n';
  const ctx = ctxOf(t, { "packages/contract/routes.ts": src },
    { path: "web:packages/contract", style: "route-table", routesExport: "routes" });
  const out = routesOf(ctx);
  assert.deepEqual(keys(out), ["GET /a"]);
  assert.equal(out.unverified.length, 1);
  const u = out.unverified[0];
  assert.ok(u.reason.startsWith("UNVERIFIED (candidate)"), u.reason);
  assert.deepEqual([u.file, u.line, u.match], ["packages/contract/routes.ts", 1, "makeRoute()"]);
});

test("route-table: an object literal of entries is read too", (t) => {
  const src = 'export const routes = {\n  list: { method: "get", path: "/b/" },\n  one: { method: "get", path: "/b/:id" },\n};\n';
  const ctx = ctxOf(t, { "contract/routes.js": src }, { path: "web:contract", style: "route-table", routesExport: "routes" });
  const out = routesOf(ctx);
  assert.deepEqual(keys(out), ["GET /b", "GET /b/:param"]);
  assert.deepEqual(out.routes.map((r) => r.line), [2, 3]);
  assert.deepEqual(out.unverified, []);
});

test("an unknown style gives one location-less UNVERIFIED naming contract.style", (t) => {
  const ctx = ctxOf(t, { "openapi.json": "{}" }, { path: "web:openapi.json", style: "graphql" });
  const out = routesOf(ctx);
  assert.deepEqual(out.routes, []);
  assert.equal(out.unverified.length, 1);
  const u = out.unverified[0];
  assert.equal(u.id, "S1.handlers");
  assert.ok(u.reason.startsWith("UNVERIFIED (needs spec)"), u.reason);
  assert.match(u.reason, /contract\.style/);
  assert.deepEqual([u.file, u.line], [null, null]);
  assert.equal(u.match, "contract.style");
});

test("contract.path null gives one location-less UNVERIFIED naming contract.path", (t) => {
  const out = routesOf(ctxOf(t, { "a.ts": "a\n" }, { path: null, style: "openapi" }));
  assert.deepEqual(out.routes, []);
  assert.equal(out.unverified.length, 1);
  assert.ok(out.unverified[0].reason.startsWith("UNVERIFIED (needs spec)"), out.unverified[0].reason);
  assert.match(out.unverified[0].reason, /contract\.path/);
  assert.deepEqual([out.unverified[0].file, out.unverified[0].line], [null, null]);
});

test("a missing routeFunction or routesExport names the key", (t) => {
  const calls = routesOf(ctxOf(t, { "c/a.ts": "a\n" }, { path: "web:c", style: "route-calls" }));
  assert.equal(calls.unverified.length, 1);
  assert.match(calls.unverified[0].reason, /^UNVERIFIED \(needs spec\).*contract\.routeFunction/);
  const table = routesOf(ctxOf(t, { "c/a.ts": "a\n" }, { path: "web:c", style: "route-table", routesExport: null }));
  assert.equal(table.unverified.length, 1);
  assert.match(table.unverified[0].reason, /^UNVERIFIED \(needs spec\).*contract\.routesExport/);
});

test("a contract.path that names no file gives one UNVERIFIED naming contract.path", (t) => {
  const out = routesOf(ctxOf(t, { "a.ts": "a\n" }, { path: "web:docs/none.yaml", style: "openapi" }));
  assert.deepEqual(out.routes, []);
  assert.equal(out.unverified.length, 1);
  assert.match(out.unverified[0].reason, /^UNVERIFIED \(needs spec\).*contract\.path/);
});

test("Review Focus 3: a contract under a folder with a space, profiled with a Windows-style ref, is found", (t) => {
  const ctx = ctxOf(t, { "docs/My Api/openapi.yaml": OPENAPI_YAML }, { path: "web:docs\\My Api\\openapi.yaml", style: "openapi" });
  const out = routesOf(ctx);
  assert.deepEqual(out.unverified, []);
  assert.deepEqual(keys(out), ["GET /users/:param", "DELETE /users/:param"]);
  assert.equal(out.routes[0].file, "docs/My Api/openapi.yaml");
});

test("Review Focus 4: a secret file inside contract.path is never read and never reported", (t) => {
  const secret = "Account" + "Key=" + "abcdefgh12345678XYZ";
  const files = {
    "contract/openapi.json": JSON.stringify(OPENAPI),
    "contract/appsettings.Production.json": JSON.stringify({ paths: { "/leak": { get: {} } }, conn: secret }),
    "src/contract/appsettings.Production.json": JSON.stringify({ conn: secret }),
    "src/contract/routes.ts": 'export const routes = [{ method: "GET", path: "/a" }];\n',
  };
  for (const contract of [
    { path: "web:contract", style: "openapi" },
    { path: "web:contract/appsettings.Production.json", style: "openapi" },
    { path: "web:src/contract", style: "route-table", routesExport: "routes" },
    { path: "web:src/contract", style: "route-calls", routeFunction: "defineRoute" },
  ]) {
    const ctx = ctxOf(t, files, contract);
    const asked = [];
    const { readSource, sourceOf } = ctx.st;
    ctx.st = { ...ctx.st, readSource: (repo, rel) => { asked.push(rel); return readSource(repo, rel); },
      sourceOf: (repo, rel) => { asked.push(rel); return sourceOf(repo, rel); } };
    const out = routesOf(ctx);
    assert.ok(!asked.some((rel) => rel.includes("appsettings")), `${contract.path}: ${asked.join(", ")}`);
    const json = JSON.stringify({ ...out, schema: out.schema ? [...out.schema] : null });
    assert.ok(!json.includes("abcdefgh12345678"), json);
    assert.ok(!json.includes("/leak"), json);
  }
});

test("a file whose shapes stop early reports its routes plus one UNVERIFIED (candidate)", (t) => {
  const deep = "[".repeat(1200) + "]".repeat(1200);
  const src = `export const routes = [{ method: "GET", path: "/a" }];\nconst x = ${deep};\n`;
  const ctx = ctxOf(t, { "c/routes.ts": src }, { path: "web:c", style: "route-table", routesExport: "routes" });
  const out = routesOf(ctx);
  assert.deepEqual(keys(out), ["GET /a"]);
  assert.equal(out.unverified.length, 1);
  assert.ok(out.unverified[0].reason.startsWith("UNVERIFIED (candidate)"), out.unverified[0].reason);
  assert.equal(out.unverified[0].file, "c/routes.ts");
});
