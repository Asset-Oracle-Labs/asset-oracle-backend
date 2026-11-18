import { test } from "node:test";
import assert from "node:assert/strict";
import { developerApiHosts, isDeveloperApiHost } from "./developerHost.js";

test("developer API address is recognised, the backend's own is not", () => {
  const hosts = developerApiHosts({});
  assert.ok(isDeveloperApiHost("api-testnet.assetoracleapp.xyz", hosts));
  assert.ok(isDeveloperApiHost("API-TESTNET.assetoracleapp.xyz:443", hosts));
  assert.ok(isDeveloperApiHost("api.assetoracleapp.xyz.", hosts));
  assert.ok(!isDeveloperApiHost("asset-oracle-testnet-backend.onrender.com", hosts));
  assert.ok(!isDeveloperApiHost("testnet.assetoracleapp.xyz", hosts));
  assert.ok(!isDeveloperApiHost(undefined, hosts));
});

test("DEVELOPER_API_HOSTS replaces the defaults", () => {
  const hosts = developerApiHosts({ DEVELOPER_API_HOSTS: "dev.example.com, Other.example.com" });
  assert.ok(isDeveloperApiHost("other.example.com", hosts));
  assert.ok(!isDeveloperApiHost("api-testnet.assetoracleapp.xyz", hosts));
});
