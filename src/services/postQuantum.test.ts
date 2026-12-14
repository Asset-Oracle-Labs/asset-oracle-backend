import test from "node:test";
import assert from "node:assert/strict";
import { opensslOffersHybridPqTls, postQuantumTlsLine } from "./postQuantum.js";

test("OpenSSL 3.5 and newer offer hybrid post-quantum TLS; older versions do not", () => {
  assert.equal(opensslOffersHybridPqTls("3.5.2"), true);
  assert.equal(opensslOffersHybridPqTls("3.5.9+quic"), true);
  assert.equal(opensslOffersHybridPqTls("3.6.0"), true);
  assert.equal(opensslOffersHybridPqTls("4.0.0"), true);
  assert.equal(opensslOffersHybridPqTls("3.0.13+quic"), false);
  assert.equal(opensslOffersHybridPqTls("3.4.1"), false);
  assert.equal(opensslOffersHybridPqTls(""), false);
  assert.equal(opensslOffersHybridPqTls("unknown"), false);
});

test("the start-up line says plainly whether post-quantum TLS is ready", () => {
  assert.match(postQuantumTlsLine({ node: "22.20.0", openssl: "3.5.2" }), /ready/);
  assert.match(postQuantumTlsLine({ node: "22.11.0", openssl: "3.0.15+quic" }), /NOT available.*22\.20\.0/);
});

test("the Node.js version this repository requires bundles post-quantum TLS", async () => {
  const { readFile } = await import("node:fs/promises");
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8")) as { engines: { node: string } };
  const minimum = /(\d+)\.(\d+)\.(\d+)/.exec(pkg.engines.node);
  assert.ok(minimum, "engines.node must name a full minimum version");
  const [major, minor] = [Number(minimum[1]), Number(minimum[2])];
  assert.ok(major > 22 || (major === 22 && minor >= 20), "Node.js 22.20.0 is the first 22.x with OpenSSL 3.5");
});
