// The next contract version (not deployed): Markets V7, Verify V2, Quick Rounds V2, position exchange V2, parlay V2,
// proposal fee escrow V2 and the Agent Allowance contract. Covers what is new: actions in a person's name through an
// allowance they signed, audit fixes D2, D7, D9, D10 and D11, the 21 Dec 2026 external review's AOA-01 to AOA-04, and the
// 22 Dec 2026 final review's allowance findings (price limits, signed intents tied to their grant, parlay picks). Behaviour that is unchanged is covered by the
// existing V5, V6, Quick Rounds and escrow tests.
import { expect } from "chai";
import { artifacts, ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import type { Signer } from "ethers";

const HOUR = 3600;
const DAY = 24 * HOUR;
const ROUND = 300;
const YES = 1, NO = 2;
const E1 = ethers.id("evidence-1");
const E2 = ethers.id("evidence-2");
const USDT = (n: number) => ethers.parseUnits(String(n), 6);
const PRICE = (usd: number) => BigInt(Math.round(usd * 1e8));
const A = { STAKE: 0, QUICK_BET: 1, PLACE_BUY: 2, PLACE_SELL: 3, FILL_SELL: 4, FILL_BUY: 5, CANCEL_ORDER: 6, PARLAY: 7 };
const ALL_ACTIONS = 0xff;
const coder = ethers.AbiCoder.defaultAbiCoder();

async function fixture() {
  const [owner, treasury, pool, alice, bob, carol, outsider, bot, rules, agentWallet, v1, v2, v3, v4, v5] = await ethers.getSigners();
  const agent = ethers.Wallet.createRandom().connect(ethers.provider); // the key a person's AI holds
  const Token = await ethers.getContractFactory("MockStablecoin");
  const usdt = await Token.deploy("Tether USD", "USDT", 6);
  const verify = await (await ethers.getContractFactory("AssetOracleVerifyV2")).deploy(owner.address);
  const rewardsPot = await (await ethers.getContractFactory("AssetOracleRewardsPot"))
    .deploy(owner.address, await usdt.getAddress(), treasury.address, bot.address, owner.address);
  const manager = await (await ethers.getContractFactory("AssetOracleMarketManagerV7"))
    .deploy(owner.address, treasury.address, pool.address, await verify.getAddress(), await rewardsPot.getAddress());
  await manager.configureStablecoin(1, await usdt.getAddress(), 6);
  const validators = [v1, v2, v3, v4, v5];
  await verify.configureValidators(validators.map((v) => v.address) as never);
  await verify.setRequester(await manager.getAddress(), true);
  const exchange = await (await ethers.getContractFactory("AssetOraclePositionExchangeV2"))
    .deploy(owner.address, await manager.getAddress(), await usdt.getAddress(), treasury.address);
  const parlay = await (await ethers.getContractFactory("AssetOracleParlayV2"))
    .deploy(owner.address, await manager.getAddress(), await usdt.getAddress());
  const quick = await (await ethers.getContractFactory("QuickRoundsV2"))
    .deploy(owner.address, await usdt.getAddress(), bot.address, treasury.address);
  const gateway = await (await ethers.getContractFactory("AssetOracleAgentAllowance")).deploy(
    owner.address, await usdt.getAddress(), await manager.getAddress(), await exchange.getAddress(),
    await parlay.getAddress(), [await quick.getAddress()], rules.address, USDT(10_000),
  );
  const gw = await gateway.getAddress();
  await manager.setAgentGateway(gw);
  await exchange.setAgentGateway(gw);
  await parlay.setAgentGateway(gw);
  await quick.setAgentGateway(gw);

  for (const user of [alice, bob, carol]) {
    await usdt.mint(user.address, USDT(100_000));
    for (const spender of [manager, exchange, parlay, quick, gateway]) {
      await usdt.connect(user).approve(await spender.getAddress(), ethers.MaxUint256);
    }
  }
  const now = await time.latest();
  const closeTime = now + 2 * DAY;
  const create = async (close: number) => {
    await manager.createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms the event by the deadline.",
      "https://official.example/result", close, HOUR);
    return Number(await manager.marketCount());
  };
  const id = await create(closeTime);
  const id2 = await create(closeTime + DAY);
  const id3 = await create(closeTime + 2 * DAY);

  const limits = (over: Partial<Record<string, bigint | number>> = {}) => ({
    dailyBudget: USDT(5_000), perAction: USDT(1_000), perMarket: USDT(2_000), actions: ALL_ACTIONS,
    maxActionsPerDay: 1_440, validUntil: now + 30 * DAY, minSellPriceBps: 5_000, maxBuyPriceBps: 9_500, ...over,
  });
  const domain = { name: "Asset Oracle Agent Allowance", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: gw };
  const types = { Intent: [
    { name: "user", type: "address" }, { name: "agent", type: "address" }, { name: "action", type: "uint8" },
    { name: "marketId", type: "uint256" }, { name: "data", type: "bytes" }, { name: "maxSpend", type: "uint256" },
    { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint64" }, { name: "epoch", type: "uint64" },
    { name: "grantId", type: "uint64" },
  ] };
  let nextNonce = 1;
  /** An intent under the person's current grant to the agent (its epoch and grant id read from the contract). */
  const intent = async (user: { address: string }, action: number, marketId: number, data: string, maxSpend = USDT(100_000), over: Record<string, unknown> = {}) => {
    const base: Record<string, unknown> = {
      user: user.address, agent: agent.address, action, marketId, data, maxSpend, nonce: nextNonce++,
      deadline: (await time.latest()) + HOUR, ...over,
    };
    const view = await gateway.allowanceOf(base.user as string, base.agent as string);
    return { ...base, epoch: view.epoch, grantId: view.grantId, ...over } as Record<string, unknown> & { nonce: number };
  };
  const sign = async (i: Record<string, unknown>, agentKey: Signer = agent, rulesKey: Signer = rules) =>
    [await agentKey.signTypedData(domain, types, i), await rulesKey.signTypedData(domain, types, i)] as const;
  const run = async (i: Record<string, unknown>, agentKey: Signer = agent, rulesKey: Signer = rules) => {
    const [a, r] = await sign(i, agentKey, rulesKey);
    return gateway.connect(bot).execute(i as never, a, r);
  };
  const stakeData = (yes: boolean, amount: bigint) => coder.encode(["bool", "uint256"], [yes, amount]);

  /** Close a market, have three validators propose YES or NO, and return its question id. */
  const propose = async (marketId: number, outcome: number) => {
    const market = await manager.getMarket(marketId);
    if ((await time.latest()) < Number(market.closeTime)) await time.increaseTo(Number(market.closeTime));
    await manager.closeMarket(marketId);
    const qid = Number(await manager.verifyQuestionId(marketId));
    for (const v of validators.slice(0, 3)) await verify.connect(v).vote(qid, outcome, E1);
    return qid;
  };
  return {
    owner, treasury, pool, alice, bob, carol, outsider, bot, rules, agentWallet, agent, validators, usdt, verify, manager,
    exchange, parlay, quick, gateway, rewardsPot, id, id2, id3, closeTime, create, limits, intent, sign, run, stakeData, propose,
  };
}

type F = Awaited<ReturnType<typeof fixture>>;

describe("Next contract version", function () {
  it("every new contract stays under the 24 KB contract size limit", async function () {
    for (const name of ["AssetOracleMarketManagerV7", "AssetOracleVerifyV2", "QuickRoundsV2", "AssetOraclePositionExchangeV2",
      "AssetOracleParlayV2", "ProposalFeeEscrowV2", "AssetOracleAgentAllowance", "AssetOracleRewardsPot"]) {
      const artifact = await artifacts.readArtifact(name);
      const runtime = (artifact.deployedBytecode.length - 2) / 2;
      console.log(`      ${name}: ${runtime} bytes (limit 24576)`);
      expect(runtime, name).to.be.lessThanOrEqual(24_576);
    }
  });

  describe("on-behalf functions", function () {
    it("the Agent Allowance contract is set once, and only it can act in someone's name", async function () {
      const f = await fixture();
      for (const c of [f.manager, f.exchange, f.parlay, f.quick]) {
        await expect((c as never as { setAgentGateway(a: string): Promise<unknown> }).setAgentGateway(await f.usdt.getAddress()))
          .to.be.reverted;
      }
      await expect(f.manager.connect(f.alice).stakeFor(f.alice.address, f.id, true, USDT(5)))
        .to.be.revertedWithCustomError(f.manager, "NotAllowed");
      await expect(f.quick.connect(f.alice).betFor(f.bob.address, await f.quick.currentBettingRound(), true, USDT(5)))
        .to.be.revertedWithCustomError(f.quick, "NotAllowed");
      await expect(f.exchange.connect(f.alice).placeBuyFor(f.bob.address, f.id, true, USDT(1), 500_000n))
        .to.be.revertedWithCustomError(f.exchange, "NotAllowed");
      await expect(f.parlay.connect(f.alice).createFor(f.bob.address, [f.id, f.id2], [true, true], USDT(5)))
        .to.be.revertedWithCustomError(f.parlay, "NotAllowed");
    });

    it("anyone can collect finished Quick Rounds or a finished parlay, and the money only goes to its owner", async function () {
      const f = await fixture();
      await expect(f.quick.connect(f.outsider).claimFor(f.alice.address, [])).to.be.revertedWithCustomError(f.quick, "NothingToClaim");
      await expect(f.parlay.connect(f.outsider).withdrawFor(99)).to.be.revertedWithCustomError(f.parlay, "InvalidParlay");
    });
  });

  describe("Agent Allowance", function () {
    it("stakes in the person's own name, pulling exactly the stake and fee, and holds nothing afterwards", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const before = await f.usdt.balanceOf(f.alice.address);
      const i = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(100)));
      await expect(f.run(i)).to.emit(f.gateway, "AgentAction").withArgs(f.alice.address, f.agent.address, A.STAKE, f.id, USDT(102), i.nonce);
      expect(before - (await f.usdt.balanceOf(f.alice.address))).to.equal(USDT(102));
      expect((await f.manager.positions(f.id, f.alice.address)).yes).to.equal(USDT(100));
      expect(await f.manager.tradingFeePaid(f.id, f.alice.address)).to.equal(USDT(2));
      expect(await f.manager.ownStake(f.id, f.alice.address)).to.equal(USDT(100));
      expect(await f.usdt.balanceOf(await f.gateway.getAddress())).to.equal(0n);
      expect(await f.usdt.allowance(await f.gateway.getAddress(), await f.manager.getAddress())).to.equal(0n);
      const view = await f.gateway.allowanceOf(f.alice.address, f.agent.address);
      expect(view.usable).to.equal(true);
      expect(view.spentToday).to.equal(USDT(102));
      expect(view.actionsToday).to.equal(1n);
    });

    it("a refund on a cancelled market goes to the person, trading fee included", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(false, USDT(50))));
      await f.manager.cancelMarket(f.id, ethers.id("test"));
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.manager.connect(f.alice).refundCancelled(f.id);
      expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(USDT(51));
    });

    it("needs both the agent's signature and the rules service's countersignature", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const i = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)));
      // The rules key alone, the agent key alone, and a stranger's key are all refused.
      await expect(f.run(i, f.rules, f.rules)).to.be.revertedWithCustomError(f.gateway, "BadSignature");
      await expect(f.run(i, f.agent, f.agent)).to.be.revertedWithCustomError(f.gateway, "BadSignature");
      await expect(f.run(i, f.outsider, f.rules)).to.be.revertedWithCustomError(f.gateway, "BadSignature");
      // A signed intent can't be changed on the way: a bigger stake breaks both signatures.
      const [a, r] = await f.sign(i);
      const changed = { ...i, data: f.stakeData(true, USDT(900)) };
      await expect(f.gateway.connect(f.bot).execute(changed as never, a, r)).to.be.revertedWithCustomError(f.gateway, "BadSignature");
      await f.gateway.connect(f.bot).execute(i as never, a, r);
      await expect(f.gateway.connect(f.bot).execute(i as never, a, r)).to.be.revertedWithCustomError(f.gateway, "NonceUsed");
    });

    it("refuses an agent the person never granted, or a grant for someone else", async function () {
      const f = await fixture();
      await f.gateway.connect(f.bob).grant(f.agent.address, f.limits());
      const i = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)));
      await expect(f.run(i)).to.be.revertedWithCustomError(f.gateway, "NoAllowance");
    });

    it("enforces the per-action, per-market and daily limits, the intent's own cap and the daily action count", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({
        dailyBudget: USDT(2_540), perAction: USDT(1_020), perMarket: USDT(1_530), maxActionsPerDay: 5,
      }));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(1_001)))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit"); // 1,021.02 with the 2% fee is over 1,020 per action
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(100)), USDT(100))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit"); // the intent itself allows only 100 with the fee
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(1_000))));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(600)))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit"); // 1,632 in one market is over 1,530
      await f.run(await f.intent(f.alice, A.STAKE, f.id2, f.stakeData(true, USDT(1_000))));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id3, f.stakeData(true, USDT(500)))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit"); // 2,550 today is over 2,540
      await f.run(await f.intent(f.alice, A.STAKE, f.id3, f.stakeData(true, USDT(400))));
      // The next UTC day starts afresh.
      await time.increase(DAY);
      await f.run(await f.intent(f.alice, A.STAKE, f.id3, f.stakeData(false, USDT(1_000))));
      expect((await f.gateway.allowanceOf(f.alice.address, f.agent.address)).spentToday).to.equal(USDT(1_020));
    });

    it("stops after the daily number of actions", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ maxActionsPerDay: 2 }));
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(2))));
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(2))));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(2)))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit");
    });

    it("only permits the actions the person chose", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ actions: 1 << A.QUICK_BET }));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)))))
        .to.be.revertedWithCustomError(f.gateway, "ActionNotAllowed");
    });

    it("grants are checked: budget within the chain ceiling, an end date within 180 days, at least one action", async function () {
      const f = await fixture();
      const now = await time.latest();
      for (const bad of [
        { dailyBudget: USDT(10_001) }, { perAction: USDT(5_001) }, { perMarket: 0 }, { actions: 0 }, { actions: 1 << 8 },
        { maxActionsPerDay: 0 }, { validUntil: now }, { validUntil: now + 181 * DAY },
        // Selling or buying positions needs a price limit, at most one token per unit.
        { minSellPriceBps: 0 }, { minSellPriceBps: 10_001 }, { maxBuyPriceBps: 0 }, { maxBuyPriceBps: 10_001 },
        { actions: 1 << A.FILL_BUY, minSellPriceBps: 0 }, { actions: 1 << A.FILL_SELL, maxBuyPriceBps: 0 },
      ]) {
        await expect(f.gateway.connect(f.alice).grant(f.agent.address, f.limits(bad))).to.be.revertedWithCustomError(f.gateway, "InvalidLimits");
      }
      await expect(f.gateway.connect(f.alice).grant(f.alice.address, f.limits())).to.be.revertedWithCustomError(f.gateway, "InvalidAddress");
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ dailyBudget: USDT(10_000), perAction: USDT(10_000) }));
      // Without selling or buying positions, the price limits aren't needed.
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ actions: 1 << A.STAKE, minSellPriceBps: 0, maxBuyPriceBps: 0 }));
    });

    it("a lowered chain ceiling holds existing allowances to it", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      await expect(f.gateway.connect(f.alice).setCeiling(USDT(100))).to.be.revertedWithCustomError(f.gateway, "OwnableUnauthorizedAccount");
      await f.gateway.setCeiling(USDT(100));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(100)))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit");
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(98)))); // 99.96 with the 2% fee
    });

    it("the person can end one allowance, every allowance, or one signed intent, without Asset Oracle", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const pending = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)));
      const [a, r] = await f.sign(pending);
      await f.gateway.connect(f.alice).revokeAll();
      expect((await f.gateway.allowanceOf(f.alice.address, f.agent.address)).usable).to.equal(false);
      await expect(f.gateway.connect(f.bot).execute(pending as never, a, r)).to.be.revertedWithCustomError(f.gateway, "NoAllowance");

      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const next = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)));
      await f.gateway.connect(f.alice).cancelNonce(next.nonce);
      await expect(f.run(next)).to.be.revertedWithCustomError(f.gateway, "NonceUsed");

      await f.gateway.connect(f.alice).revoke(f.agent.address);
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)))))
        .to.be.revertedWithCustomError(f.gateway, "NoAllowance");
      await expect(f.gateway.connect(f.alice).revoke(f.agent.address)).to.be.revertedWithCustomError(f.gateway, "NoAllowance");
    });

    it("dropping the USDT approval stops spending even with a valid allowance", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      await f.usdt.connect(f.alice).approve(await f.gateway.getAddress(), 0);
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10))))).to.be.reverted;
    });

    it("an allowance ends by itself at its end date, and intents past their deadline are refused", async function () {
      const f = await fixture();
      const now = await time.latest();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ validUntil: now + HOUR }));
      const late = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)), USDT(100_000), { deadline: now + 60 });
      await time.increase(120);
      await expect(f.run(late)).to.be.revertedWithCustomError(f.gateway, "Expired");
      await time.increase(HOUR);
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)))))
        .to.be.revertedWithCustomError(f.gateway, "Expired");
    });

    it("the owner can pause agents or zero the rules key, but cannot act for anyone", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      await f.gateway.setPaused(true);
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)))))
        .to.be.revertedWithCustomError(f.gateway, "AgentsPaused");
      await f.gateway.setPaused(false);
      await f.gateway.setRulesSigner(ethers.ZeroAddress);
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)))))
        .to.be.revertedWithCustomError(f.gateway, "AgentsPaused");
      // Even with the rules key and its own agent key, the owner can't spend Alice's money: she never granted that agent.
      await f.gateway.setRulesSigner(f.owner.address);
      const i = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)), USDT(100_000), { agent: f.owner.address });
      await expect(f.run(i, f.owner, f.owner)).to.be.revertedWithCustomError(f.gateway, "NoAllowance");
      await expect(f.gateway.renounceOwnership()).to.be.revertedWithCustomError(f.gateway, "InvalidAddress");
    });

    it("an intent signed for one deployment does not work on another", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const other = await (await ethers.getContractFactory("AssetOracleAgentAllowance")).deploy(
        f.owner.address, await f.usdt.getAddress(), await f.manager.getAddress(), await f.exchange.getAddress(),
        await f.parlay.getAddress(), [], f.rules.address, USDT(10_000));
      await f.usdt.connect(f.alice).approve(await other.getAddress(), ethers.MaxUint256);
      await other.connect(f.alice).grant(f.agent.address, f.limits());
      const i = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)));
      const [a, r] = await f.sign(i);
      await expect(other.connect(f.bot).execute(i as never, a, r)).to.be.revertedWithCustomError(other, "BadSignature");
    });

    it("bets on Quick Rounds in the person's name; the person's winnings can be collected by anyone, paid to the person", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const now = await time.latest();
      const round = Math.ceil((now + 1) / ROUND) * ROUND + ROUND;
      await time.increaseTo(round - ROUND + 10);
      const qr = await f.quick.getAddress();
      await expect(f.run(await f.intent(f.alice, A.QUICK_BET, 0, coder.encode(["address", "uint64", "bool", "uint256"], [await f.usdt.getAddress(), round, true, USDT(10)]))))
        .to.be.revertedWithCustomError(f.gateway, "InvalidIntent"); // not one of the deployment's Quick Rounds contracts
      await f.run(await f.intent(f.alice, A.QUICK_BET, 0, coder.encode(["address", "uint64", "bool", "uint256"], [qr, round, true, USDT(100)])));
      await f.quick.connect(f.bob).bet(round, false, USDT(100));
      expect((await f.quick.positionOf(round, f.alice.address)).amount).to.equal(USDT(100));
      await time.increaseTo(round + 60);
      await f.quick.connect(f.bot).recordPrice(round, PRICE(100_000), 3);
      await time.increaseTo(round + ROUND + 60);
      await f.quick.connect(f.bot).recordPrice(round + ROUND, PRICE(100_500), 3);
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.quick.connect(f.outsider).claimFor(f.alice.address, [round]);
      expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(USDT(190)); // 100 back + 100 won - 10% fee
      // The Quick Rounds maximum of 100 per bet still applies to agents.
      const next = round + 3 * ROUND;
      await time.increaseTo(next - ROUND + 10);
      await expect(f.run(await f.intent(f.alice, A.QUICK_BET, 0, coder.encode(["address", "uint64", "bool", "uint256"], [qr, next, true, USDT(101)]))))
        .to.be.revertedWithCustomError(f.quick, "AmountOutOfRange");
    });

    it("trades on the exchange in the person's name: buy orders, sells, fills and cancels", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      await f.manager.connect(f.bob).stake(f.id, true, USDT(500));
      await f.manager.connect(f.bob).setPositionOperator(await f.exchange.getAddress(), true);
      // Bob offers 100 YES at 0.60; Alice's agent buys 50 of it.
      await f.exchange.connect(f.bob).placeSell(f.id, true, USDT(100), 600_000n);
      const fill = coder.encode(["uint256", "uint256"], [1, USDT(50)]);
      await expect(f.run(await f.intent(f.alice, A.FILL_SELL, f.id2, fill))).to.be.revertedWithCustomError(f.gateway, "InvalidIntent");
      await f.run(await f.intent(f.alice, A.FILL_SELL, f.id, fill));
      expect((await f.manager.positions(f.id, f.alice.address)).yes).to.equal(USDT(50));
      // Alice's agent places a buy order; its deposit comes back to Alice on cancel.
      await f.run(await f.intent(f.alice, A.PLACE_BUY, f.id, coder.encode(["bool", "uint256", "uint256"], [false, USDT(20), 400_000n])));
      expect((await f.exchange.orders(2)).maker).to.equal(f.alice.address);
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.run(await f.intent(f.alice, A.CANCEL_ORDER, f.id, coder.encode(["uint256"], [2])));
      expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(USDT(8));
      // Selling needs Alice's own approval of the exchange on the market contract.
      const sell = coder.encode(["bool", "uint256", "uint256"], [true, USDT(10), 700_000n]);
      await f.run(await f.intent(f.alice, A.PLACE_SELL, f.id, sell));
      expect((await f.exchange.orders(3)).maker).to.equal(f.alice.address);
      await f.exchange.connect(f.carol).placeBuy(f.id, true, USDT(10), 650_000n);
      const cashOut = coder.encode(["uint256", "uint256"], [4, USDT(10)]);
      await expect(f.run(await f.intent(f.alice, A.FILL_BUY, f.id, cashOut))).to.be.revertedWithCustomError(f.manager, "NotAllowed");
      await f.manager.connect(f.alice).setPositionOperator(await f.exchange.getAddress(), true);
      const b2 = await f.usdt.balanceOf(f.alice.address);
      await f.run(await f.intent(f.alice, A.FILL_BUY, f.id, cashOut));
      expect((await f.usdt.balanceOf(f.alice.address)) - b2).to.equal(USDT(6.435)); // 6.50 less the 1% fee
      expect((await f.manager.positions(f.id, f.carol.address)).yes).to.equal(USDT(10));
      // Someone else's order can't be cancelled through Alice's allowance.
      await expect(f.run(await f.intent(f.alice, A.CANCEL_ORDER, f.id, coder.encode(["uint256"], [1]))))
        .to.be.revertedWithCustomError(f.exchange, "NotMaker");
    });

    it("starts a parlay in the person's name; its payout goes to the person", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const data = coder.encode(["uint256[]", "bool[]", "uint256"], [[f.id, f.id2], [true, true], USDT(100)]);
      await expect(f.run(await f.intent(f.alice, A.PARLAY, f.id2, data))).to.be.revertedWithCustomError(f.gateway, "InvalidIntent");
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.run(await f.intent(f.alice, A.PARLAY, f.id, data));
      expect(before - (await f.usdt.balanceOf(f.alice.address))).to.equal(USDT(102));
      expect((await f.parlay.parlays(1)).owner).to.equal(f.alice.address);
      // Pick 1 is cancelled, so the parlay rolls on with the refund; the payout ends with Alice whoever collects it.
      await f.manager.cancelMarket(f.id, ethers.id("test"));
      await f.parlay.advance(1);
      await f.manager.cancelMarket(f.id2, ethers.id("test"));
      await f.parlay.advance(1);
      const b2 = await f.usdt.balanceOf(f.alice.address);
      await f.parlay.connect(f.outsider).withdrawFor(1);
      expect((await f.usdt.balanceOf(f.alice.address)) - b2).to.be.greaterThan(USDT(100));
    });
  });

  describe("audit fixes", function () {
    async function disputed(f: F) {
      await f.manager.connect(f.alice).stake(f.id, true, USDT(3_000));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(1_000));
      const qid = await f.propose(f.id, YES);
      await f.manager.setDisputeBond(1, USDT(5));
      return qid;
    }

    it("D9: the deposit to dispute grows with the market (1% of the pool, at most 10,000)", async function () {
      const f = await fixture();
      expect(await f.manager.disputeBondFor(f.id)).to.equal(0n);
      await f.manager.connect(f.alice).stake(f.id, true, USDT(3_000));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(1_000));
      expect(await f.manager.disputeBondFor(f.id)).to.equal(USDT(40));
      await f.usdt.mint(f.carol.address, USDT(2_000_000));
      await f.manager.connect(f.carol).stake(f.id, false, USDT(1_996_000));
      expect(await f.manager.disputeBondFor(f.id)).to.equal(USDT(10_000));
    });

    it("D9: a position moved in, with no stake of one's own, cannot dispute", async function () {
      const f = await fixture();
      await f.manager.connect(f.alice).stake(f.id, true, USDT(3_000));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(1_000));
      await f.manager.connect(f.bob).transferPosition(f.bob.address, f.id, false, 1n, f.carol.address);
      const qid = await f.propose(f.id, YES);
      expect(qid).to.be.greaterThan(0);
      await expect(f.manager.connect(f.carol).disputeResolution(f.id, E2)).to.be.revertedWithCustomError(f.manager, "DisputeRequiresParticipant");
      await expect(f.manager.connect(f.bob).disputeResolution(f.id, E2)).to.emit(f.manager, "DisputeBondPaid").withArgs(f.id, f.bob.address, USDT(40));
    });

    it("D2: a dispute that times out keeps the proposed result, and the deposit is forfeited", async function () {
      const f = await fixture();
      const qid = await disputed(f);
      await f.manager.connect(f.bob).disputeResolution(f.id, E2);
      await time.increase(7 * DAY + 1);
      await f.manager.finalizeMarket(f.id);
      const q = await f.verify.getQuestion(qid);
      expect(q.outcome).to.equal(YES);
      expect(q.decidedBy).to.equal(4); // DISPUTE_TIMEOUT
      expect((await f.manager.getMarket(f.id)).outcome).to.equal(YES);
      expect(await f.manager.withdrawable(f.treasury.address, await f.usdt.getAddress())).to.equal(USDT(48) + USDT(40)); // 60% of the 80 trading fee (40% went to the rewards pot) + deposit
      expect(await f.manager.withdrawable(await f.rewardsPot.getAddress(), await f.usdt.getAddress())).to.equal(USDT(32));
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.manager.connect(f.alice).claim(f.id);
      expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(USDT(3_950)); // stake + 95% of the losing pool
    });

    it("D2: when the dispute changes the result, the deposit still comes back", async function () {
      const f = await fixture();
      const qid = await disputed(f);
      await f.manager.connect(f.bob).disputeResolution(f.id, E2);
      for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).voteOnDispute(qid, NO, E2);
      await time.increase(HOUR + 1);
      await f.manager.finalizeMarket(f.id);
      expect((await f.manager.getMarket(f.id)).outcome).to.equal(NO);
      expect(await f.manager.withdrawable(f.bob.address, await f.usdt.getAddress())).to.equal(USDT(40));
    });

    it("D11: the owner can cancel only before closing time", async function () {
      const f = await fixture();
      await time.increaseTo(f.closeTime);
      await expect(f.manager.cancelMarket(f.id, ethers.id("late"))).to.be.revertedWithCustomError(f.manager, "MarketNotOpen");
      await f.manager.cancelMarket(f.id2, ethers.id("early"));
    });

    it("D7: a new price is checked against the last recorded price, even across a gap", async function () {
      const f = await fixture();
      const now = await time.latest();
      const t0 = Math.ceil((now + 1) / ROUND) * ROUND;
      await time.increaseTo(t0 + 10);
      await f.quick.connect(f.bot).recordPrice(t0, PRICE(100_000), 3);
      expect(await f.quick.lastRecordedTime()).to.equal(t0);
      // Three boundaries later the boundary before is blank; version 1 checked nothing here. 5% + 2% allowed now.
      const t3 = t0 + 3 * ROUND;
      await time.increaseTo(t3 + 10);
      await expect(f.quick.connect(f.bot).recordPrice(t3, PRICE(108_000), 3)).to.be.revertedWithCustomError(f.quick, "PriceJumpTooLarge");
      await f.quick.connect(f.bot).recordPrice(t3, PRICE(106_900), 3);
      // A price for an earlier blank boundary is also checked against the last price.
      await expect(f.quick.connect(f.bot).recordPrice(t3 - ROUND, PRICE(90_000), 3)).to.be.revertedWithCustomError(f.quick, "PriceJumpTooLarge");
      await f.quick.connect(f.bot).recordPrice(t3 - ROUND, PRICE(105_000), 3);
      expect(await f.quick.lastRecordedTime()).to.equal(t3, "an earlier boundary doesn't move the last recorded price");
      // After an outage longer than an hour, prices start afresh.
      const later = t3 + 13 * ROUND;
      await time.increaseTo(later + 10);
      await f.quick.connect(f.bot).recordPrice(later, PRICE(140_000), 3);
      // The 15% ceiling on the gap allowance.
      const t4 = later + 12 * ROUND;
      await time.increaseTo(t4 + 10);
      await expect(f.quick.connect(f.bot).recordPrice(t4, PRICE(161_100), 3)).to.be.revertedWithCustomError(f.quick, "PriceJumpTooLarge");
      await f.quick.connect(f.bot).recordPrice(t4, PRICE(160_900), 3);
    });

    it("S1: positions can't be moved to a wallet announced to take a validator seat, and it can vote once seated", async function () {
      const f = await fixture();
      await f.manager.connect(f.alice).stake(f.id, true, USDT(3_000));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(1_000));
      await f.verify.announceValidatorReplacement(0, f.outsider.address);
      expect(await f.verify.isValidatorOrPending(f.outsider.address)).to.equal(true);
      await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 1n, f.outsider.address))
        .to.be.revertedWithCustomError(f.manager, "ValidatorCannotStake");
      await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 1n, await f.manager.getAddress()))
        .to.be.revertedWithCustomError(f.manager, "InvalidAddress");

      await time.increaseTo(Number(await f.verify.pendingValidatorEffectiveAt(0)));
      await f.verify.applyValidatorReplacement(0);
      await f.manager.closeMarket(f.id);
      const qid = Number(await f.manager.verifyQuestionId(f.id));
      await expect(f.verify.connect(f.outsider).vote(qid, YES, E1)).to.not.be.reverted;
    });

    it("S1: once a seat change is cancelled, that wallet can receive positions again", async function () {
      const f = await fixture();
      await f.manager.connect(f.alice).stake(f.id, true, USDT(3_000));
      await f.verify.announceValidatorReplacement(1, f.outsider.address);
      await f.verify.cancelValidatorReplacement(1);
      expect(await f.verify.isValidatorOrPending(f.outsider.address)).to.equal(false);
      await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, USDT(10), f.outsider.address))
        .to.emit(f.manager, "PositionTransferred");
    });

    it("S2: a transfer to a new wallet moves at least the minimum and leaves at least the minimum, unless the whole side moves", async function () {
      const f = await fixture();
      await f.manager.setMinimumStake(1, USDT(10));
      const id = await f.create(f.closeTime);
      await f.manager.connect(f.alice).stake(id, true, USDT(100));
      await f.manager.connect(f.bob).stake(id, true, USDT(50));
      await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, id, true, USDT(5), f.carol.address))
        .to.be.revertedWithCustomError(f.manager, "StakeBelowMinimum");
      await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, id, true, USDT(95), f.carol.address))
        .to.be.revertedWithCustomError(f.manager, "StakeBelowMinimum");
      // Between wallets already in the market, any amount still moves.
      await f.manager.connect(f.alice).transferPosition(f.alice.address, id, true, 1n, f.bob.address);
      // The whole side can always move to a new wallet.
      await f.manager.connect(f.bob).transferPosition(f.bob.address, id, true, USDT(50) + 1n, f.carol.address);
      expect((await f.manager.positions(id, f.carol.address)).yes).to.equal(USDT(50) + 1n);
      expect(await f.manager.participantCountByMarket(id)).to.equal(3n);
    });

    it("AOA-01: a wallet that moved its whole stake out can no longer dispute", async function () {
      const f = await fixture();
      await f.manager.setMinimumStake(1, USDT(10));
      const id = await f.create(f.closeTime);
      await f.manager.connect(f.alice).stake(id, true, USDT(3_000));
      await f.manager.connect(f.bob).stake(id, false, USDT(1_000));
      await f.manager.connect(f.carol).stake(id, false, USDT(500));
      // Bob sells his whole position; Carol sells part and keeps more than the minimum of her own.
      await f.manager.connect(f.bob).transferPosition(f.bob.address, id, false, USDT(1_000), f.outsider.address);
      await f.manager.connect(f.carol).transferPosition(f.carol.address, id, false, USDT(400), f.alice.address);
      expect(await f.manager.ownStake(id, f.bob.address)).to.equal(0n);
      expect(await f.manager.ownStake(id, f.carol.address)).to.equal(USDT(100));
      await f.propose(id, YES);
      await expect(f.manager.connect(f.bob).disputeResolution(id, E2)).to.be.revertedWithCustomError(f.manager, "DisputeRequiresParticipant");
      await expect(f.manager.connect(f.outsider).disputeResolution(id, E2)).to.be.revertedWithCustomError(f.manager, "DisputeRequiresParticipant");
      await expect(f.manager.connect(f.carol).disputeResolution(id, E2)).to.emit(f.manager, "MarketDisputed");
    });

    it("AOA-01: own stake left below the minimum after a transfer out no longer counts", async function () {
      const f = await fixture();
      await f.manager.setMinimumStake(1, USDT(10));
      const id = await f.create(f.closeTime);
      await f.manager.connect(f.alice).stake(id, true, USDT(3_000));
      await f.manager.connect(f.bob).stake(id, false, USDT(1_000));
      await f.manager.connect(f.carol).stake(id, false, USDT(15));
      // Carol moves 10 to Bob (already in the market), keeping a 5 position of her own: below the minimum of 10.
      await f.manager.connect(f.carol).transferPosition(f.carol.address, id, false, USDT(10), f.bob.address);
      expect(await f.manager.ownStake(id, f.carol.address)).to.equal(USDT(5));
      await f.propose(id, YES);
      await expect(f.manager.connect(f.carol).disputeResolution(id, E2)).to.be.revertedWithCustomError(f.manager, "DisputeRequiresParticipant");
    });

    it("AOA-02: only the market's own creator (or the owner) names its fee creator", async function () {
      const f = await fixture();
      await f.manager.setMarketCreator(f.carol.address, true);
      // Carol is a creator, but f.id was created by the owner: she can't name its fee creator.
      await expect(f.manager.connect(f.carol).setFeeCreator(f.id, f.carol.address)).to.be.revertedWithCustomError(f.manager, "NotAllowed");
      await f.manager.connect(f.carol).createMarket(1, "Will Carol's event happen?", "YES if the official source confirms it.",
        "https://official.example/carol", f.closeTime, HOUR);
      const carolMarket = Number(await f.manager.marketCount());
      await expect(f.manager.connect(f.carol).setFeeCreator(carolMarket, f.bob.address))
        .to.emit(f.manager, "FeeCreatorSet").withArgs(carolMarket, f.bob.address);
      // The owner can still name one on a market someone else created.
      await f.manager.connect(f.carol).createMarket(1, "Will Carol's second event happen?", "YES if the official source confirms it.",
        "https://official.example/carol-2", f.closeTime, HOUR);
      const carolMarket2 = Number(await f.manager.marketCount());
      await expect(f.manager.setFeeCreator(carolMarket2, f.alice.address)).to.emit(f.manager, "FeeCreatorSet").withArgs(carolMarket2, f.alice.address);
      // A wallet without the creator role is refused as before.
      await expect(f.manager.connect(f.outsider).setFeeCreator(f.id3, f.outsider.address)).to.be.revertedWithCustomError(f.manager, "NotAllowed");
    });

    it("AOA-03: the rules key (or the allowance contract) can't be granted as an agent", async function () {
      const f = await fixture();
      await expect(f.gateway.connect(f.alice).grant(f.rules.address, f.limits())).to.be.revertedWithCustomError(f.gateway, "InvalidAddress");
      await expect(f.gateway.connect(f.alice).grant(await f.gateway.getAddress(), f.limits())).to.be.revertedWithCustomError(f.gateway, "InvalidAddress");
      // If the rules key is later moved to an address that is already someone's agent, one key no longer passes both checks.
      await f.gateway.connect(f.alice).grant(f.agentWallet.address, f.limits());
      await f.gateway.setRulesSigner(f.agentWallet.address);
      const i = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)), USDT(100_000), { agent: f.agentWallet.address });
      await expect(f.run(i, f.agentWallet, f.agentWallet)).to.be.revertedWithCustomError(f.gateway, "BadSignature");
    });

    it("AOA-04: revoking and granting again does not reset the per-market limit", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ perAction: USDT(1_020), perMarket: USDT(1_530) }));
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(1_000))));
      expect(await f.gateway.spentOnMarket(f.alice.address, f.agent.address, f.id)).to.equal(USDT(1_020));
      await f.gateway.connect(f.alice).revoke(f.agent.address);
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ perAction: USDT(1_020), perMarket: USDT(1_530) }));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(600)))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit"); // 1,632 in one market is over 1,530, even under the new grant
      await f.gateway.connect(f.alice).revokeAll();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ perAction: USDT(1_020), perMarket: USDT(1_530) }));
      await expect(f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(600)))))
        .to.be.revertedWithCustomError(f.gateway, "OverLimit");
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(500)))); // 1,530 exactly
    });

    it("final review H1: a sale below the person's lowest sell price is refused on-chain", async function () {
      const f = await fixture();
      // Alice holds 300 YES of a 300/700 market and lets her agent sell, at no less than 0.80 a unit.
      await f.manager.connect(f.alice).stake(f.id, true, USDT(300));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(700));
      await f.manager.connect(f.alice).setPositionOperator(await f.exchange.getAddress(), true);
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ minSellPriceBps: 8_000 }));
      // The thief's buy order at 0.10: cashing Alice out into it is refused, whatever the rules service signed.
      await f.exchange.connect(f.carol).placeBuy(f.id, true, USDT(300), 100_000n);
      const cashOut = coder.encode(["uint256", "uint256"], [1, USDT(300)]);
      await expect(f.run(await f.intent(f.alice, A.FILL_BUY, f.id, cashOut))).to.be.revertedWithCustomError(f.gateway, "PriceOutOfBounds");
      await expect(f.run(await f.intent(f.alice, A.PLACE_SELL, f.id, coder.encode(["bool", "uint256", "uint256"], [true, USDT(300), 100_000n]))))
        .to.be.revertedWithCustomError(f.gateway, "PriceOutOfBounds");
      expect((await f.manager.positions(f.id, f.alice.address)).yes).to.equal(USDT(300));
      // At the limit, the sale goes through.
      await f.exchange.connect(f.carol).placeBuy(f.id, true, USDT(10), 800_000n);
      await f.run(await f.intent(f.alice, A.FILL_BUY, f.id, coder.encode(["uint256", "uint256"], [2, USDT(10)])));
      expect((await f.manager.positions(f.id, f.alice.address)).yes).to.equal(USDT(290));
    });

    it("final review H2: a purchase above the person's highest buy price is refused on-chain", async function () {
      const f = await fixture();
      await f.manager.connect(f.carol).stake(f.id, true, USDT(10));
      await f.manager.connect(f.carol).setPositionOperator(await f.exchange.getAddress(), true);
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ maxBuyPriceBps: 9_000 }));
      // The thief offers one unit at 1,000 USDT: buying it through Alice's allowance is refused.
      await f.exchange.connect(f.carol).placeSell(f.id, true, USDT(1), USDT(1_000));
      const before = await f.usdt.balanceOf(f.alice.address);
      await expect(f.run(await f.intent(f.alice, A.FILL_SELL, f.id, coder.encode(["uint256", "uint256"], [1, USDT(1)]))))
        .to.be.revertedWithCustomError(f.gateway, "PriceOutOfBounds");
      // A buy order above the limit is refused too, even one built by hand.
      await expect(f.run(await f.intent(f.alice, A.PLACE_BUY, f.id, coder.encode(["bool", "uint256", "uint256"], [true, USDT(10), 950_000n]))))
        .to.be.revertedWithCustomError(f.gateway, "PriceOutOfBounds");
      expect(await f.usdt.balanceOf(f.alice.address)).to.equal(before);
      await f.run(await f.intent(f.alice, A.PLACE_BUY, f.id, coder.encode(["bool", "uint256", "uint256"], [true, USDT(10), 900_000n])));
    });

    it("final review M1: intents signed before revokeAll or revoke don't work after a new grant", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      const beforeRevokeAll = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)));
      const [a1, r1] = await f.sign(beforeRevokeAll);
      await f.gateway.connect(f.alice).revokeAll();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      await expect(f.gateway.connect(f.bot).execute(beforeRevokeAll as never, a1, r1)).to.be.revertedWithCustomError(f.gateway, "NoAllowance");

      const beforeRevoke = await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10)));
      const [a2, r2] = await f.sign(beforeRevoke);
      await f.gateway.connect(f.alice).revoke(f.agent.address);
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits());
      await expect(f.gateway.connect(f.bot).execute(beforeRevoke as never, a2, r2)).to.be.revertedWithCustomError(f.gateway, "NoAllowance");
      // An intent signed under the new grant works.
      await f.run(await f.intent(f.alice, A.STAKE, f.id, f.stakeData(true, USDT(10))));
    });

    it("final review L2: a parlay's stake counts against every market it picks", async function () {
      const f = await fixture();
      await f.gateway.connect(f.alice).grant(f.agent.address, f.limits({ perMarket: USDT(150) }));
      await f.run(await f.intent(f.alice, A.STAKE, f.id2, f.stakeData(true, USDT(50)))); // 51 in market 2
      const data = coder.encode(["uint256[]", "bool[]", "uint256"], [[f.id, f.id2], [true, true], USDT(100)]);
      await expect(f.run(await f.intent(f.alice, A.PARLAY, f.id, data))).to.be.revertedWithCustomError(f.gateway, "OverLimit");
      const small = coder.encode(["uint256[]", "bool[]", "uint256"], [[f.id, f.id2], [true, true], USDT(90)]);
      await f.run(await f.intent(f.alice, A.PARLAY, f.id, small));
      expect(await f.gateway.spentOnMarket(f.alice.address, f.agent.address, f.id2)).to.equal(USDT(51) + USDT(91.8));
    });

    it("final review L3: the exchange and parlay must settle in the allowance's token", async function () {
      const f = await fixture();
      const other = await (await ethers.getContractFactory("MockStablecoin")).deploy("Other", "OTH", 6);
      const otherExchange = await (await ethers.getContractFactory("AssetOraclePositionExchangeV2"))
        .deploy(f.owner.address, await f.manager.getAddress(), await other.getAddress(), f.treasury.address);
      const Gateway = await ethers.getContractFactory("AssetOracleAgentAllowance");
      await expect(Gateway.deploy(f.owner.address, await f.usdt.getAddress(), await f.manager.getAddress(), await otherExchange.getAddress(),
        await f.parlay.getAddress(), [], f.rules.address, USDT(10_000))).to.be.revertedWithCustomError(f.gateway, "InvalidAddress");
    });

    it("D10: paying first for someone else's proposal ID no longer blocks them", async function () {
      const [admin, treasury, proposer, frontRunner] = await ethers.getSigners();
      const token = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", 6);
      const escrow = await (await ethers.getContractFactory("ProposalFeeEscrowV2")).deploy(admin.address, await token.getAddress(), treasury.address);
      for (const who of [proposer, frontRunner]) {
        await token.mint(who.address, USDT(100));
        await token.connect(who).approve(await escrow.getAddress(), ethers.MaxUint256);
      }
      const proposalId = ethers.id("proposal-42");
      await escrow.connect(frontRunner).submitProposalFee(proposalId);
      await expect(escrow.connect(proposer).submitProposalFee(proposalId))
        .to.emit(escrow, "ProposalFeeEscrowed").withArgs(proposalId, proposer.address, USDT(10));
      const key = await escrow.paymentKey(proposer.address, proposalId);
      expect((await escrow.proposalPayments(key)).payer).to.equal(proposer.address);
      expect(await escrow.proposalIdOf(key)).to.equal(proposalId);
      await expect(escrow.approveAndRelease(key))
        .to.emit(escrow, "ProposalFeeReleased").withArgs(proposalId, proposer.address, treasury.address, USDT(10), admin.address);
      await expect(escrow.connect(proposer).submitProposalFee(proposalId)).to.be.revertedWithCustomError(escrow, "ProposalAlreadyExists");
      // The front-runner's own payment is still theirs to reclaim after the review window.
      await time.increase(14 * DAY);
      await escrow.connect(frontRunner).reclaimAfterTimeout(proposalId);
      expect(await token.balanceOf(frontRunner.address)).to.equal(USDT(100));
    });
  });
});
