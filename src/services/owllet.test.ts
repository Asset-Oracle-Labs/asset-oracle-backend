import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { after, before, test } from "node:test";
import express from "express";
import type { EvmChainConfig } from "../config/chainRegistry.js";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { owlletChainOffers, owlletConfig, owlletSessionBody, signOwlletWebhook, verifyOwlletWebhook } = await import("./owllet.js");
const { default: owlletRouter, owlletWebhookHandler } = await import("../routes/owllet.js");

const WALLET = "0x2dc55df612461ded5c2e80c7937f17b79b85eb57";
const FULL_ENV = {
  OWLLET_SECRET_KEY: "ow_sk_live_x", OWLLET_PUBLISHABLE_KEY: "ow_pk_live_x", OWLLET_WEBHOOK_SECRET: "whsec",
} as NodeJS.ProcessEnv;

function chain(chainId: number, name: string, extra: Partial<EvmChainConfig> = {}): EvmChainConfig {
  return {
    key: name.toLowerCase().replace(/\s+/g, "-"), chainId, name, environment: "mainnet", rpcUrls: ["https://rpc.example"], explorerUrl: "https://scan.example",
    nativeCurrency: { name: "X", symbol: "X", decimals: 18 }, confirmations: 3, enabled: true, default: false,
    contracts: { marketManager: "0x0000000000000000000000000000000000000001" },
    tokens: { USDT: { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 } }, deploymentBlocks: {},
    ...extra,
  };
}

test("Owllet works once its three settings are set, and not before", () => {
  assert.equal(owlletConfig({}).enabled, false);
  assert.equal(owlletConfig({ ...FULL_ENV, OWLLET_WEBHOOK_SECRET: "" }).enabled, false);
  assert.equal(owlletConfig({ ...FULL_ENV, OWLLET_SECRET_KEY: "ow_pk_live_wrong" }).enabled, false);
  assert.equal(owlletConfig({ ...FULL_ENV, OWLLET_API_URL: "http://core.example" }).enabled, false);
  assert.equal(owlletConfig(FULL_ENV).enabled, true);
  assert.equal(owlletConfig(FULL_ENV).apiUrl, "https://core.owlletapp.com");
});

test("webhook signatures: right secret and time pass; wrong body, secret or old time fail", () => {
  const body = Buffer.from(JSON.stringify({ event_id: "evt_1", event_type: "session.completed", data: { session_id: "ses_1" } }));
  const now = 1_797_201_120;
  const signature = `v1=${signOwlletWebhook("whsec", String(now), body)}`;
  assert.deepEqual(verifyOwlletWebhook({ secret: "whsec", signatureHeader: signature, timestampHeader: String(now), rawBody: body, nowSeconds: now + 10 }), { ok: true });
  assert.equal(verifyOwlletWebhook({ secret: "other", signatureHeader: signature, timestampHeader: String(now), rawBody: body, nowSeconds: now }).ok, false);
  assert.equal(verifyOwlletWebhook({ secret: "whsec", signatureHeader: signature, timestampHeader: String(now), rawBody: Buffer.from(`${body} `), nowSeconds: now }).ok, false);
  assert.equal(verifyOwlletWebhook({ secret: "whsec", signatureHeader: signature, timestampHeader: String(now), rawBody: body, nowSeconds: now + 301 }).ok, false);
  assert.equal(verifyOwlletWebhook({ secret: "whsec", signatureHeader: undefined, timestampHeader: String(now), rawBody: body, nowSeconds: now }).ok, false);
});

test("Add money always pays the user's own wallet; Cash out refunds to it and sends no wallet payout", () => {
  const add = owlletSessionBody({ direction: "add", wallet: WALLET, chainId: 8453, reference: "ao_add_1" });
  assert.equal(add.mode, "widget_onramp");
  assert.equal(add.direction, "onramp");
  assert.equal(add.destination_wallet?.toLowerCase(), WALLET);
  assert.equal(add.refund_wallet.toLowerCase(), WALLET);
  assert.equal(add.network, "evm:8453");
  assert.equal(add.asset, "USDT");
  assert.equal(add.currency, "NGN");
  assert.equal("bank" in add, false);
  assert.equal("amount" in add, false);
  const prefilled = owlletSessionBody({ direction: "add", wallet: WALLET, chainId: 56, reference: "ao_add_2", amountNaira: 10_000 });
  assert.equal(prefilled.amount, "10000");
  assert.equal(prefilled.amount_kind, "fiat");
  assert.equal("amount" in owlletSessionBody({ direction: "cashout", wallet: WALLET, chainId: 56, reference: "ao_cashout_2", amountNaira: 10_000 }), false);
  const out = owlletSessionBody({ direction: "cashout", wallet: WALLET, chainId: 56, reference: "ao_cashout_1" });
  assert.equal(out.mode, "widget_offramp");
  assert.equal(out.direction, "offramp");
  assert.equal(out.destination_wallet, null);
  assert.equal(out.network, "evm:56");
});

test("only BNB Smart Chain and Base with markets and USDT are offered", () => {
  const chains = [chain(42420, "Asset Chain"), chain(56, "BNB Smart Chain"), chain(8453, "Base"), chain(8454, "Other"),
    chain(56, "BNB no markets", { contracts: {} })];
  assert.deepEqual(owlletChainOffers(chains), [{ chainId: 56, name: "BNB Smart Chain" }, { chainId: 8453, name: "Base" }]);
});

const app = express();
app.post("/api/owllet/webhook", ...owlletWebhookHandler);
app.use(express.json());
app.use("/api/owllet", owlletRouter);
const server = createServer(app);
let baseUrl = "";
before(async () => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind");
  baseUrl = `http://127.0.0.1:${address.port}`;
});
after(() => { server.close(); });

test("routes: off by default, and the webhook refuses an unsigned call", async () => {
  const saved = { ...process.env };
  try {
    for (const key of Object.keys(FULL_ENV)) delete process.env[key];
    const config = await (await fetch(`${baseUrl}/api/owllet/config?address=${WALLET}`)).json();
    assert.deepEqual(config, { enabled: false });
    assert.equal((await fetch(`${baseUrl}/api/owllet/webhook`, { method: "POST", body: "{}" })).status, 503);
    Object.assign(process.env, { OWLLET_WEBHOOK_SECRET: "whsec" });
    const unsigned = await fetch(`${baseUrl}/api/owllet/webhook`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(unsigned.status, 401);
    const created = await fetch(`${baseUrl}/api/owllet/sessions/session`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ address: "nope" }) });
    assert.equal(created.status, 401);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
