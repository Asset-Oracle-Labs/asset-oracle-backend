import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const MAKER = "0x3333333333333333333333333333333333333333";
process.env.MARKET_CREATOR_WALLET_ADDRESSES = MAKER;
const { PROPOSAL_TOOLS, buildProposal, reclaimProblem } = await import("./proposalTools.js");
const { mcpTools } = await import("./tools.js");
const { ToolError } = await import("./protocol.js");

const WALLET = "0x2222222222222222222222222222222222222222";
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const good = {
  question: "Will Nigeria beat Ghana in their next friendly match?",
  description: "Nigeria and Ghana meet in a friendly. The result after 90 minutes counts, as the official match report shows it.",
  category: "Sports",
  sport: "football",
  closesAt: new Date(NOW + 10 * DAY).toISOString(),
  resolvesAt: new Date(NOW + 12 * DAY).toISOString(),
  resolutionCriteria: "YES if Nigeria wins after 90 minutes, otherwise NO, per the official match report.",
};
const tool = (name: string) => PROPOSAL_TOOLS.find((item) => item.name === name)!;
const context = { siteUrl: "https://assetoracleapp.xyz", rawTransactions: true, now: NOW };

test("the proposal tools are offered on both networks, and none reviews, approves or publishes", () => {
  for (const network of ["testnet", "mainnet"]) {
    const names = mcpTools(network).map((item) => item.name);
    for (const item of PROPOSAL_TOOLS) assert.ok(names.includes(item.name), `${item.name} on ${network}`);
  }
  assert.equal(tool("get_proposal_fee").readOnly, true);
  assert.equal(tool("prepare_market_proposal").readOnly, false);
  assert.equal(tool("prepare_proposal_fee_reclaim").readOnly, false);
  assert.equal(PROPOSAL_TOOLS.some((item) => /admin|owner|review|approve|publish|resolve/.test(item.name)), false);
});

test("a proposal is built exactly as the site's form builds it and checked by the same rules", () => {
  const { proposal, problems } = buildProposal(good);
  assert.deepEqual(problems, []);
  assert.equal(proposal.resolutionRule.sourceId, "human-validation");
  assert.equal(proposal.resolutionRule.metric, "market-outcome");
  assert.equal(proposal.resolutionRule.observationTime, good.resolvesAt);

  const bad = buildProposal({ ...good, question: "Too short?", sport: undefined, resolvesAt: good.closesAt, resolutionCriteria: "short" });
  assert.ok(bad.problems.some((problem) => problem.startsWith("question:")), bad.problems.join(" | "));
  assert.ok(bad.problems.some((problem) => problem.startsWith("sport:")), bad.problems.join(" | "));
  assert.ok(bad.problems.some((problem) => problem.startsWith("resolvesAt:")), bad.problems.join(" | "));
  assert.ok(bad.problems.some((problem) => problem.startsWith("resolutionCriteria:")), bad.problems.join(" | "));
  assert.ok(buildProposal({ ...good, closesAt: new Date(NOW - DAY).toISOString() }).problems.some((problem) => problem.startsWith("closesAt:")));
  assert.ok(buildProposal({ ...good, category: "Economics" }).problems.some((problem) => problem.startsWith("sport:")));
});

test("a market maker's proposal opens the form with every field filled in and sends nothing", async () => {
  const result = await tool("prepare_market_proposal").run({ ...good, wallet: MAKER }, context);
  const url = new URL(String(result.signLink));
  assert.equal(url.pathname, "/my-proposals/propose");
  assert.equal(url.searchParams.get("via"), "agent");
  assert.equal(url.searchParams.get("question"), good.question);
  assert.equal(url.searchParams.get("details"), good.description);
  assert.equal(url.searchParams.get("category"), "Sports");
  assert.equal(url.searchParams.get("sport"), "football");
  assert.equal(url.searchParams.get("closes"), good.closesAt);
  assert.equal(url.searchParams.get("resolves"), good.resolvesAt);
  assert.equal(url.searchParams.get("criteria"), good.resolutionCriteria);
  assert.match(String(result.costs), /^Free/);
  assert.equal("transactions" in result, false);
});

test("a regular wallet is told paid proposals are off when they are, and a bad proposal says why", async () => {
  process.env.ASSET_ORACLE_PAID_SUBMISSIONS_TESTNET_ENABLED = "false";
  await assert.rejects(tool("prepare_market_proposal").run({ ...good, wallet: WALLET }, context), (error: unknown) =>
    error instanceof ToolError && /switched off/.test(error.message));
  await assert.rejects(tool("prepare_market_proposal").run({ ...good, wallet: MAKER, question: "Short?" }, context), (error: unknown) =>
    error instanceof ToolError && /question:/.test(error.message));
  const fee = await tool("get_proposal_fee").run({ wallet: MAKER }, context);
  assert.equal(fee.fee, "10");
  assert.equal(fee.walletProposesFree, true);
});

test("a fee can be taken back only by its payer, only while pending, and only after the review window", () => {
  const paidAt = 1_000_000n;
  const timeout = 14n * 24n * 60n * 60n;
  const record = { payer: WALLET as `0x${string}`, decision: 1, paidAt, timeout };
  const after = Number(paidAt + timeout);
  assert.equal(reclaimProblem(record, WALLET, after), null);
  assert.match(reclaimProblem(record, WALLET, after - 1)!, /still has until/);
  assert.match(reclaimProblem(record, MAKER, after)!, /another wallet/);
  assert.match(reclaimProblem({ ...record, decision: 0 }, WALLET, after)!, /paid no fee for this proposal/);
  assert.match(reclaimProblem({ ...record, decision: 3 }, WALLET, after)!, /already settled \(rejected\)/);
  assert.match(reclaimProblem({ ...record, decision: 4 }, WALLET, after)!, /already settled \(reclaimed\)/);
});
