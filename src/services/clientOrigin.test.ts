import test from "node:test";
import assert from "node:assert/strict";
import { clientIp, cloudflareTrusted, trustProxySetting, visitorCountry } from "./clientOrigin.js";

function request(headers: Record<string, string>, ip = "10.0.0.1") {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  return { header: (name: string) => lower[name.toLowerCase()], ip };
}

test("without CF_ORIGIN_SECRET, Cloudflare's country header is used as before", () => {
  assert.equal(cloudflareTrusted(request({}), {}), true);
  assert.equal(visitorCountry(request({ "CF-IPCountry": "ng" }), {}), "NG");
  assert.equal(visitorCountry(request({}), {}), null);
});

test("with CF_ORIGIN_SECRET, the country header counts only when the request carries the secret", () => {
  const env = { CF_ORIGIN_SECRET: "a-long-random-secret" };
  assert.equal(visitorCountry(request({ "CF-IPCountry": "NG" }), env), null);
  assert.equal(visitorCountry(request({ "CF-IPCountry": "NG", "X-Origin-Secret": "wrong" }), env), null);
  assert.equal(visitorCountry(request({ "CF-IPCountry": "NG", "X-Origin-Secret": "a-long-random-secret" }), env), "NG");
});

test("CF-Connecting-IP is used only from verified Cloudflare requests", () => {
  const env = { CF_ORIGIN_SECRET: "s3cret" };
  assert.equal(clientIp(request({ "CF-Connecting-IP": "203.0.113.9" }), {}), "10.0.0.1");
  assert.equal(clientIp(request({ "CF-Connecting-IP": "203.0.113.9" }), env), "10.0.0.1");
  assert.equal(clientIp(request({ "CF-Connecting-IP": "203.0.113.9", "X-Origin-Secret": "s3cret" }), env), "203.0.113.9");
  assert.equal(clientIp(request({ "CF-Connecting-IP": "not an ip", "X-Origin-Secret": "s3cret" }), env), "10.0.0.1");
});

test("TRUST_PROXY takes a hop count or a list of proxy ranges, and defaults to 1", () => {
  assert.equal(trustProxySetting({}), 1);
  assert.equal(trustProxySetting({ TRUST_PROXY: "2" }), 2);
  assert.deepEqual(trustProxySetting({ TRUST_PROXY: "10.0.0.0/8, 173.245.48.0/20" }), ["10.0.0.0/8", "173.245.48.0/20"]);
});
