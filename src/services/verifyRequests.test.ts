import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_OPEN_REQUESTS, isSafeCallbackUrl, isVerifyRequestId, isVerifyStatus, maxOpenRequests, newVerifyRequestId,
  normalizeVerifyCategory, parseDisputeRequest, parseVerifyRequest, partnerWallets, publicVerifyRequest, verifyAccess, type VerifyRequestRow,
} from "./verifyRequests.js";

const PARTNER = "0x1111111111111111111111111111111111111111";
const hours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

type Body = { resolutionRule: Record<string, unknown>; [field: string]: unknown };

function validRequest(overrides: Record<string, unknown> = {}): Body {
  const resolveAfter = hours(3);
  return {
    externalId: "predictx-market-8812",
    question: "  Will Bitcoin close above $100,000 on the observation date?  ",
    rules: "YES if the CoinGecko BTC/USD price is at least 100000 at the observation time.",
    category: "digital assets",
    resolutionRule: {
      sourceId: "coingecko",
      query: { coinId: "bitcoin", vsCurrency: "usd" },
      metric: "price_usd",
      comparison: "AT_LEAST",
      targetValue: 100000,
      currency: "USD",
      observationTime: hours(2),
      description: "YES if the approved BTC/USD source records at least $100,000.",
    },
    resolveAfter,
    ...overrides,
  };
}

function issuesOf(body: unknown): { path: string; message: string }[] {
  const parsed = parseVerifyRequest(body);
  assert.equal(parsed.ok, false, "expected the request to be rejected");
  return parsed.ok ? [] : parsed.issues;
}

test("accepts a valid partner question, trims text and applies the default challenge window", () => {
  const parsed = parseVerifyRequest(validRequest({ callbackUrl: "https://api.predictx.example/oracle/callback" }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.value.category, "Digital Assets");
  assert.equal(parsed.value.question, "Will Bitcoin close above $100,000 on the observation date?");
  assert.equal(parsed.value.challengeWindowSeconds, 24 * 3_600);
  assert.equal(parsed.value.callbackUrl, "https://api.predictx.example/oracle/callback");
  assert.equal(parsed.value.sport, null);
});

test("accepts a chosen challenge window within 1 to 168 hours and rejects one outside it", () => {
  const ok = parseVerifyRequest(validRequest({ challengeWindowHours: 1 }));
  assert.equal(ok.ok && ok.value.challengeWindowSeconds, 3_600);
  assert.ok(issuesOf(validRequest({ challengeWindowHours: 0 })).some((i) => i.path === "challengeWindowHours"));
  assert.ok(issuesOf(validRequest({ challengeWindowHours: 169 })).some((i) => i.path === "challengeWindowHours"));
  assert.ok(issuesOf(validRequest({ challengeWindowHours: 1.5 })).some((i) => i.path === "challengeWindowHours"));
});

test("normalizes the same category names as the markets API", () => {
  assert.equal(normalizeVerifyCategory("Crypto"), "Digital Assets");
  assert.equal(normalizeVerifyCategory(" rwa "), "RWA");
  assert.equal(normalizeVerifyCategory("weather"), null);
  assert.ok(issuesOf(validRequest({ category: "weather" })).some((i) => i.path === "category"));
});

test("requires resolveAfter at least 10 minutes ahead and at most 400 days ahead", () => {
  assert.ok(issuesOf(validRequest({ resolveAfter: new Date(Date.now() + 60_000).toISOString() })).some((i) => i.path === "resolveAfter"));
  assert.ok(issuesOf(validRequest({ resolveAfter: hours(24 * 401) })).some((i) => i.path === "resolveAfter"));
  assert.ok(issuesOf(validRequest({ resolveAfter: "next week" })).some((i) => i.path === "resolveAfter"));
});

test("refuses an observation time after resolveAfter", () => {
  const body = validRequest();
  body.resolutionRule.observationTime = hours(5);
  assert.ok(issuesOf(body).some((i) => i.path === "resolutionRule.observationTime"));
});

test("applies the market rules: providers must be enabled for the category", () => {
  const body = validRequest({ category: "sports", sport: "football" });
  body.resolutionRule = { ...body.resolutionRule, sourceId: "sportmonks", metric: "data.length", query: { date: hours(2).slice(0, 10) } };
  assert.ok(issuesOf(body).some((i) => i.path === "resolutionRule.sourceId"));
});

test("reports proposal-schema problems under the partner's field names", () => {
  const issues = issuesOf(validRequest({ rules: "too short" }));
  assert.ok(issues.some((i) => i.path === "rules"));
  assert.ok(!issues.some((i) => i.path === "description" || i.path === "closesAt"));
});

test("externalId allows letters, digits and . _ : - only", () => {
  assert.ok(issuesOf(validRequest({ externalId: "market 12" })).some((i) => i.path === "externalId"));
  assert.ok(issuesOf(validRequest({ externalId: "" })).some((i) => i.path === "externalId"));
  assert.equal(parseVerifyRequest(validRequest({ externalId: "px:market_12.v-2" })).ok, true);
});

test("callback addresses must be public https", () => {
  assert.equal(isSafeCallbackUrl("https://api.predictx.example/oracle/callback"), true);
  for (const bad of [
    "http://api.predictx.example/cb", "https://localhost/cb", "https://app.localhost/cb", "https://127.0.0.1/cb",
    "https://10.0.0.5/cb", "https://192.168.1.10/cb", "https://172.20.0.1/cb", "https://169.254.169.254/latest",
    "https://[::1]/cb", "https://user:pass@api.example.com/cb", "https://intranet/cb", "not a url",
  ]) {
    assert.equal(isSafeCallbackUrl(bad), false, bad);
  }
  assert.ok(issuesOf(validRequest({ callbackUrl: "http://api.predictx.example/cb" })).some((i) => i.path === "callbackUrl"));
});

test("access: off unless enabled, testnet-only unless mainnet is enabled, enrolled partners only", () => {
  const on = { VERIFY_ENABLED: "true", VERIFY_PARTNER_WALLETS: `${PARTNER.toUpperCase().replace("0X", "0x")}, not-a-wallet` };
  assert.deepEqual(verifyAccess({ env: {}, network: "testnet", wallet: PARTNER }), { ok: false, status: 503, code: "VERIFY_DISABLED", error: "Asset Oracle Verify is not available yet." });
  assert.equal(verifyAccess({ env: on, network: "mainnet", wallet: PARTNER }).ok, false);
  assert.equal(verifyAccess({ env: { ...on, VERIFY_MAINNET_ENABLED: "true" }, network: "mainnet", wallet: PARTNER }).ok, true);
  const noWallet = verifyAccess({ env: on, network: "testnet", wallet: null });
  assert.equal(!noWallet.ok && noWallet.status, 401);
  const stranger = verifyAccess({ env: on, network: "testnet", wallet: "0x2222222222222222222222222222222222222222" });
  assert.equal(!stranger.ok && stranger.code, "NOT_A_PARTNER");
  assert.equal(verifyAccess({ env: on, network: "testnet", wallet: PARTNER }).ok, true);
  assert.deepEqual([...partnerWallets(on)], [PARTNER]);
});

test("open-request limit defaults to 100 and accepts a positive whole-number override", () => {
  assert.equal(maxOpenRequests({}), DEFAULT_MAX_OPEN_REQUESTS);
  assert.equal(maxOpenRequests({ VERIFY_MAX_OPEN_REQUESTS: "25" }), 25);
  assert.equal(maxOpenRequests({ VERIFY_MAX_OPEN_REQUESTS: "-3" }), DEFAULT_MAX_OPEN_REQUESTS);
});

test("request IDs and statuses", () => {
  const id = newVerifyRequestId();
  assert.equal(isVerifyRequestId(id), true);
  assert.notEqual(id, newVerifyRequestId());
  assert.equal(isVerifyRequestId("vr_short"), false);
  assert.equal(isVerifyRequestId("1; DROP TABLE"), false);
  assert.equal(isVerifyStatus("FINAL"), true);
  assert.equal(isVerifyStatus("final"), false);
});

test("the public shape converts times and never exposes the partner wallet", () => {
  const row = {
    id: "vr_abcdefghijklmnopqrstuvwx", external_id: "x-1", status: "ACCEPTED", question: "Q?", rules: "R", category: "Digital Assets",
    sport: null, resolution_rule: { sourceId: "coingecko" }, resolve_after: new Date("2026-12-31T00:30:00Z"),
    challenge_window_seconds: 7_200, callback_url: null, outcome: null, evidence_hash: null, status_reason: null, chain_id: 42421,
    created_at: "2026-11-21T08:00:00Z", updated_at: "2026-11-21T08:00:00Z", proposed_at: null, finalized_at: null, cancelled_at: null,
    partner_wallet: PARTNER, api_key_id: 7,
  } as VerifyRequestRow;
  const out = publicVerifyRequest(row);
  assert.equal(out.challengeWindowHours, 2);
  assert.equal(out.resolveAfter, "2026-12-31T00:30:00.000Z");
  assert.equal(out.createdAt, "2026-11-21T08:00:00.000Z");
  assert.equal(JSON.stringify(out).includes(PARTNER), false);
  assert.equal("apiKeyId" in out, false);
});

test("disputes need a 10+ character reason and an optional public https evidence link", () => {
  const ok = parseDisputeRequest({ reason: "The match was abandoned at half time.", evidenceUrl: "https://example.org/report" });
  assert.equal(ok.ok && ok.evidenceUrl, "https://example.org/report");
  assert.equal(parseDisputeRequest({ reason: "wrong" }).ok, false);
  assert.equal(parseDisputeRequest({ reason: "The source was revised later.", evidenceUrl: "http://example.org" }).ok, false);
  assert.equal(parseDisputeRequest({ reason: "The source was revised later." }).ok, true);
});

test("the public shape carries evidence, votes and the dispute when present", () => {
  const row = {
    id: "vr_abcdefghijklmnopqrstuvwx", external_id: "x-1", status: "PROPOSED", question: "Q?", rules: "R", category: "Digital Assets",
    sport: null, resolution_rule: {}, resolve_after: "2026-12-31T00:30:00Z", challenge_window_seconds: 86_400, callback_url: null,
    outcome: "YES", evidence_hash: `0x${"ab".repeat(32)}`, status_reason: null, chain_id: 42421,
    created_at: "2026-11-21T08:00:00Z", updated_at: "2026-11-21T08:00:00Z", proposed_at: "2026-12-31T01:00:00Z", finalized_at: null, cancelled_at: null,
    evidence: {
      provider: "coingecko", sourceUrl: "https://api.coingecko.com/x", retrievedAt: "2026-12-31T00:31:00.000Z", metric: "price_usd",
      observedValue: 101000, comparison: "AT_LEAST", targetValue: 100000, proposedOutcome: "YES", contentHash: "c".repeat(64),
      evidenceHash: `0x${"ab".repeat(32)}`, payload: "{}",
    },
  } as VerifyRequestRow;
  const out = publicVerifyRequest(row, {
    votes: [{ validator_address: PARTNER, round: "resolution", outcome: "YES", evidence_hash: "0x1", source_url: "https://a", recorded_at: "2026-12-31T00:40:00Z" }],
    dispute: { reason: "Revised", evidence_url: null, filed_at: "2026-12-31T02:00:00Z", decided_at: null, decision: null },
  });
  assert.equal(out.evidence?.proposedOutcome, "YES");
  assert.equal(out.evidence && "contentHash" in out.evidence, false);
  assert.equal(out.votes.length, 1);
  assert.equal(out.votes[0].recordedAt, "2026-12-31T00:40:00.000Z");
  assert.equal(out.dispute?.filedAt, "2026-12-31T02:00:00.000Z");
  assert.deepEqual(publicVerifyRequest({ ...row, evidence: undefined }).votes, []);
});
