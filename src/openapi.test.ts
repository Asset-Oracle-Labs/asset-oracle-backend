import { strict as assert } from "node:assert";
import test from "node:test";
import { readFileSync } from "node:fs";
import { OPENAPI_PUBLIC_PATHS, openApiDocument } from "./openapi.js";

/** Public routes declared in apiServer.ts (key management, health and the spec itself are not data routes). */
function declaredRoutes(): string[] {
  const source = readFileSync(new URL("./apiServer.ts", import.meta.url), "utf8");
  const routes: string[] = [];
  for (const match of source.matchAll(/\b(v1|developerRouter)\.get\("([^"]+)"/g)) {
    const path = (match[1] === "v1" ? "/v1" : "") + (match[2] === "/" && match[1] === "v1" ? "" : match[2]);
    if (path === "/" || path === "/health" || path === "/openapi.json" || path.startsWith("/keys")) continue;
    routes.push(path.replace(/:([A-Za-z]+)/g, "{$1}"));
  }
  return routes.sort();
}

test("every public GET route is in the OpenAPI document, and nothing else", () => {
  const document = openApiDocument();
  assert.deepEqual(Object.keys(document.paths).sort(), [...OPENAPI_PUBLIC_PATHS].sort());
  assert.deepEqual(declaredRoutes(), [...OPENAPI_PUBLIC_PATHS].sort());
});

test("the document is OpenAPI 3.1 with key security and the terms link", () => {
  const document = openApiDocument(["https://example.test"]);
  assert.equal(document.openapi, "3.1.0");
  assert.equal(document.servers[0].url, "https://example.test");
  assert.equal(document.components.securitySchemes.ApiKey.name, "X-API-Key");
  assert.match(document.info.termsOfService, /api-terms/);
  assert.ok(JSON.stringify(document.paths["/v1/data/feeds/{id}"]).includes("shalom-price"));
});
