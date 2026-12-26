import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeFunctionData, parseAbi } from "viem";

process.env.DATABASE_URL ||= "postgresql://unit-test:unit-test@127.0.0.1:5432/unit_test";
const { approvalTransaction, quickBetTransactions, stakeTransactions } = await import("./actions.js");
const { TRANSACTIONS_NOTE, signed, withoutCoveredApprovals } = await import("./common.js");
const { LINK_ONLY_REASONS, withLinkOnlyNote } = await import("./tools.js");

const SITE = "https://testnet.assetoracleapp.xyz";
const TOKEN = "0x5f7277C83fDbB55D04aa86cef530fF606D8E5dEF";
const MANAGER = "0x1111111111111111111111111111111111111111";
const QUICK = "0x2222222222222222222222222222222222222222";
const WALLET = "0x3333333333333333333333333333333333333333";
const on = { siteUrl: SITE, rawTransactions: true, now: 0 };
const off = { siteUrl: SITE, rawTransactions: false, now: 0 };
const value = { action: "stake", signLink: `${SITE}/markets/42?side=yes&amount=10&via=agent` };
const stake = () => stakeTransactions({ chainId: 42421, token: TOKEN, manager: MANAGER, marketId: "42", side: "YES", units: 10_000_000n });
const allowance = (amount: bigint | null) => async () => amount;

test("switched off, a prepare result is the sign link alone, as before", async () => {
  const result = await signed(off, value, stake, WALLET, { read: allowance(0n) });
  assert.equal(result.signLink, value.signLink);
  assert.equal("transactions" in result, false);
  assert.equal("transactionsNote" in result, false);
  assert.match(String(result.nextStep), /Give the person the signLink/);
});

test("switched on without a wallet, the sign link stays and the note says to pass the wallet", async () => {
  for (const wallet of [undefined, null, "", "not-a-wallet"]) {
    const result = await signed(on, value, stake, wallet, { read: allowance(0n) });
    assert.equal(result.signLink, value.signLink);
    assert.equal("transactions" in result, false);
    assert.match(String(result.transactionsNote), /wallet/);
  }
});

test("with a wallet, the result carries the approval then the stake, for that wallet, beside the sign link", async () => {
  const result = await signed(on, value, stake, WALLET.toLowerCase(), { read: allowance(0n) }) as Record<string, unknown>;
  assert.equal(result.signLink, value.signLink);
  assert.equal(result.transactionsFor, WALLET);
  assert.equal(result.transactionsNote, TRANSACTIONS_NOTE);
  const steps = result.transactions as Array<Record<string, unknown>>;
  assert.deepEqual(steps.map((step) => [step.step, step.kind]), [["approve", "approval"], ["stake", "action"]]);
  for (const step of steps) {
    assert.equal(step.from, WALLET);
    assert.equal(step.chainId, 42421);
    assert.equal(step.value, "0");
    assert.equal(typeof step.description, "string");
  }
  assert.equal(steps[0].to, TOKEN);
  assert.deepEqual(steps[0].approves, { token: TOKEN, spender: MANAGER, amount: "10100000" });
  const approval = decodeFunctionData({ abi: parseAbi(["function approve(address,uint256)"]), data: steps[0].data as `0x${string}` });
  assert.deepEqual(approval.args, [MANAGER, 10_100_000n]);
  assert.equal(steps[1].to, MANAGER);
  // Every value can be sent as JSON: amounts are strings, never bigints.
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("the approval is left out only when the wallet's allowance already covers it", async () => {
  const steps = stake();
  assert.deepEqual((await withoutCoveredApprovals(steps, WALLET, allowance(10_100_000n))).map((step) => step.step), ["stake"]);
  assert.deepEqual((await withoutCoveredApprovals(steps, WALLET, allowance(10_099_999n))).map((step) => step.step), ["approve", "stake"]);
  // An allowance that can't be read keeps the approval.
  assert.deepEqual((await withoutCoveredApprovals(steps, WALLET, allowance(null))).map((step) => step.step), ["approve", "stake"]);
});

test("the allowance is read for the right token, owner and spender", async () => {
  const seen: unknown[] = [];
  await withoutCoveredApprovals([approvalTransaction({ chainId: 56, token: TOKEN, spender: QUICK, amount: 5n, description: "x" })], WALLET,
    async (...args) => { seen.push(args); return 0n; });
  assert.deepEqual(seen, [[56, TOKEN, WALLET, QUICK]]);
});

test("a Quick Rounds bet says until when its transactions work", async () => {
  const round = 1_800_000_000;
  const result = await signed(on, value, () => quickBetTransactions({ chainId: 42421, token: TOKEN, contract: QUICK, round, direction: "DOWN", units: 5_000_000n }),
    WALLET, { validUntil: round, read: allowance(0n) }) as Record<string, unknown>;
  assert.equal(result.transactionsValidUntil, new Date(round * 1000).toISOString());
  assert.deepEqual((result.transactions as Array<{ step: string }>).map((step) => step.step), ["approve", "quick_round_bet"]);
});

test("the note says the server never sends and who may sign", () => {
  assert.match(TRANSACTIONS_NOTE, /never sends anything/);
  assert.match(TRANSACTIONS_NOTE, /own wallet/);
  assert.match(TRANSACTIONS_NOTE, /signLink/);
});

test("link-only actions say why they have no transaction, only when transactions are on", () => {
  const link = { action: "comment", signLink: `${SITE}/markets/1?via=agent` };
  assert.equal("transactionsNote" in withLinkOnlyNote("prepare_comment", link, false), false);
  assert.match(String(withLinkOnlyNote("prepare_comment", link, true).transactionsNote), /no transaction/);
  assert.equal(withLinkOnlyNote("prepare_market_proposal", link, true).transactionsNote, LINK_ONLY_REASONS.prepare_market_proposal);
  // A result that already has transactions or a note, or no link, is left as it was.
  const withTx = { ...link, transactions: [] };
  assert.equal(withLinkOnlyNote("prepare_stake", withTx, true), withTx);
  const noted = { ...link, transactionsNote: "x" };
  assert.equal(withLinkOnlyNote("prepare_stake", noted, true).transactionsNote, "x");
  const typedData = { action: "agent_action" };
  assert.equal(withLinkOnlyNote("prepare_agent_action", typedData, true), typedData);
});
