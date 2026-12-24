import { strict as assert } from "node:assert";
import test from "node:test";
import { DEFAULT_MAX_POOL, DEFAULT_MAX_STAKE_PER_WALLET, influenceCaps, influenceKind, influenceRoom, marketInfluence } from "./influenceableMarkets.js";

test("markets on numbers a player can move are recognised (deep audit D1)", () => {
  assert.equal(influenceKind({ sourceId: "afriflux", metric: "inflow_usd" }), "deposits");
  assert.equal(influenceKind({ sourceId: "AfriFlux", metric: "wallets" }), "deposits");
  assert.equal(influenceKind({ sourceId: "wikipedia", metric: "views_lead" }), "page-views");
  assert.equal(influenceKind({ sourceId: "assetclaw", metric: "volume_change_24h_pct" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetclaw", metric: "trades_change_24h_pct" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetclaw", metric: "nft_sales_7d" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetclaw", metric: "nft_mints_7d" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetclaw", metric: "chain_pulse" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetclaw", metric: "whale_trades_24h" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetclaw", metric: "median_price_change_24h_pct" }), "thin-price");
  assert.equal(influenceKind({ sourceId: "assetchain", metric: "price_usd" }), "thin-price");
  assert.equal(influenceKind({ sourceId: "assetchain", metric: "volume_24h_usd" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetchain", metric: "transfers_24h" }), "transfers");
  // Asset Chain network day markets (25 Dec 2026).
  assert.equal(influenceKind({ sourceId: "assetchain-network", metric: "transactions" }), "transfers");
  assert.equal(influenceKind({ sourceId: "assetchain-network", metric: "dex_volume_usd" }), "own-trading");
  assert.equal(influenceKind({ sourceId: "assetchain-network", metric: "tvl_usd" }), "deposits");
});

test("ordinary markets carry no label", () => {
  assert.equal(influenceKind({ sourceId: "coingecko", metric: "price_usd" }), null);
  assert.equal(influenceKind({ sourceId: "football-data", metric: "home_win" }), null);
  assert.equal(influenceKind({ sourceId: "assetchain", metric: "total_supply" }), null);
  assert.equal(influenceKind(null), null);
  assert.equal(influenceKind({}), null);
  assert.equal(marketInfluence({ sourceId: "fred", metric: "observations.0.value" }), null);
});

test("caps default to the proposed amounts and can be changed in settings", () => {
  assert.deepEqual(influenceCaps({}), { maxStakePerWallet: DEFAULT_MAX_STAKE_PER_WALLET, maxPool: DEFAULT_MAX_POOL });
  assert.deepEqual(influenceCaps({ INFLUENCEABLE_MAX_STAKE_PER_WALLET: "10", INFLUENCEABLE_MAX_POOL: "100" }), { maxStakePerWallet: 10, maxPool: 100 });
  // Nonsense values fall back; the market cap is never below one wallet's cap.
  assert.deepEqual(influenceCaps({ INFLUENCEABLE_MAX_STAKE_PER_WALLET: "abc", INFLUENCEABLE_MAX_POOL: "1" }), { maxStakePerWallet: DEFAULT_MAX_STAKE_PER_WALLET, maxPool: DEFAULT_MAX_POOL });
  assert.deepEqual(influenceCaps({ INFLUENCEABLE_MAX_STAKE_PER_WALLET: "50", INFLUENCEABLE_MAX_POOL: "20" }), { maxStakePerWallet: 50, maxPool: 50 });
  const label = marketInfluence({ sourceId: "afriflux", metric: "wallets" }, {});
  assert.ok(label && label.note.length > 0 && label.maxStakePerWallet === DEFAULT_MAX_STAKE_PER_WALLET);
});

test("room left is the smaller of the wallet's and the market's", () => {
  const caps = { maxStakePerWallet: 25, maxPool: 250 };
  assert.equal(influenceRoom(caps, 0, 0), 25);
  assert.equal(influenceRoom(caps, 20, 100), 5);
  assert.equal(influenceRoom(caps, 0, 240), 10);
  assert.equal(influenceRoom(caps, 30, 0), 0);
  assert.equal(influenceRoom(caps, 0, 300), 0);
});

test("people's proposals on a number a player can move are flagged to the owner (deep audit D5)", async () => {
  const { ownerOnlyProposalNotes } = await import("./influenceableMarkets.js");
  const card = (input: { title: string; lines?: string[] }) => `${input.title} | ${(input.lines ?? []).join(" ")}`;
  const notes = ownerOnlyProposalNotes([
    { id: "a", status: "PENDING_APPROVAL", question: "Wikipedia views?", resolutionRule: { sourceId: "wikipedia", metric: "views" } },
    { id: "b", status: "PENDING_APPROVAL", question: "BTC price?", resolutionRule: { sourceId: "coingecko", metric: "price_usd" } },
    { id: "c", status: "APPROVED", question: "AfriFlux?", resolutionRule: { sourceId: "afriflux", metric: "inflow_usd" } },
  ], card, {});
  assert.deepEqual(notes.map((note) => note.key), ["owner-only-proposal:a"]);
  assert.match(notes[0].text, /Only the owner wallet can approve it/);
});
