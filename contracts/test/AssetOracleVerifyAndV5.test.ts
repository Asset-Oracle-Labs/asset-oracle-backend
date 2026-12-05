// Asset Oracle Verify (five validators, three matching votes) and Asset Oracle Markets V5, which takes every result
// from Verify. Each test names the settlement rule it checks.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const YES = 1, NO = 2, INVALID = 3;
const Q = { VOTING: 1, PROPOSED: 2, DISPUTED: 3, FINAL: 4 };
const BY = { VOTES: 1, SPLIT: 2, VOTING_DEADLINE: 3, DISPUTE_TIMEOUT: 4 };
const M = { CLOSED: 1, SETTLED: 3, REFUNDABLE: 4 };
const HOUR = 3600, DAY = 24 * HOUR;
const E1 = ethers.id("evidence-1");
const E2 = ethers.id("evidence-2");

async function verifyFixture() {
  const signers = await ethers.getSigners();
  const [owner, app, outsider, v1, v2, v3, v4, v5, newValidator] = signers;
  const Verify = await ethers.getContractFactory("AssetOracleVerify");
  const verify = await Verify.deploy(owner.address);
  await verify.configureValidators([v1.address, v2.address, v3.address, v4.address, v5.address]);
  await verify.setRequester(app.address, true);
  return { owner, app, outsider, validators: [v1, v2, v3, v4, v5], newValidator, verify };
}

type VF = Awaited<ReturnType<typeof verifyFixture>>;

async function ask(f: VF, ref = 1, challenge = HOUR) {
  await f.verify.connect(f.app).requestResolution(ref, challenge);
  return Number(await f.verify.questionOf(f.app.address, ref));
}

describe("AssetOracleVerify", function () {
  it("sets five distinct validators once", async function () {
    const f = await verifyFixture();
    expect(await f.verify.validatorRosterConfigured()).to.equal(true);
    for (const v of f.validators) expect(await f.verify.isValidator(v.address)).to.equal(true);
    expect(await f.verify.isValidator(f.outsider.address)).to.equal(false);
    await expect(f.verify.configureValidators(f.validators.map((v) => v.address) as never))
      .to.be.revertedWithCustomError(f.verify, "ValidatorRosterLocked");

    const Verify = await ethers.getContractFactory("AssetOracleVerify");
    const fresh = await Verify.deploy(f.owner.address);
    const dup = [f.validators[0], f.validators[0], f.validators[2], f.validators[3], f.validators[4]].map((v) => v.address);
    await expect(fresh.configureValidators(dup as never)).to.be.revertedWithCustomError(fresh, "DuplicateValidator");
    await expect(fresh.connect(f.outsider).configureValidators(f.validators.map((v) => v.address) as never))
      .to.be.revertedWithCustomError(fresh, "OwnableUnauthorizedAccount");
  });

  it("only approved requesters ask, once per reference, with a 1-hour to 7-day window", async function () {
    const f = await verifyFixture();
    await expect(f.verify.connect(f.outsider).requestResolution(1, HOUR)).to.be.revertedWithCustomError(f.verify, "NotRequester");
    await expect(f.verify.connect(f.app).requestResolution(1, HOUR - 1)).to.be.revertedWithCustomError(f.verify, "InvalidChallengePeriod");
    await expect(f.verify.connect(f.app).requestResolution(1, 7 * DAY + 1)).to.be.revertedWithCustomError(f.verify, "InvalidChallengePeriod");
    const id = await ask(f);
    expect(id).to.equal(1);
    expect((await f.verify.getQuestion(id)).status).to.equal(Q.VOTING);
    await expect(f.verify.connect(f.app).requestResolution(1, HOUR)).to.be.revertedWithCustomError(f.verify, "AlreadyAsked");
  });

  it("three matching votes propose; two do not; each seat votes once; outsiders cannot vote", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    const [v1, v2, v3] = f.validators;
    await expect(f.verify.connect(f.outsider).vote(id, YES, E1)).to.be.revertedWithCustomError(f.verify, "UnauthorizedValidator");
    await expect(f.verify.connect(v1).vote(id, 0, E1)).to.be.revertedWithCustomError(f.verify, "InvalidOutcome");
    await expect(f.verify.connect(v1).vote(id, YES, ethers.ZeroHash)).to.be.revertedWithCustomError(f.verify, "InvalidEvidence");
    await f.verify.connect(v1).vote(id, YES, E1);
    await expect(f.verify.connect(v1).vote(id, YES, E1)).to.be.revertedWithCustomError(f.verify, "DuplicateVote");
    await f.verify.connect(v2).vote(id, YES, E1);
    expect((await f.verify.getQuestion(id)).status).to.equal(Q.VOTING);
    await expect(f.verify.connect(v3).vote(id, YES, E1)).to.emit(f.verify, "ResultProposed").withArgs(id, YES, E1, BY.VOTES, 0);
    const question = await f.verify.getQuestion(id);
    expect(question.status).to.equal(Q.PROPOSED);
    expect(question.outcome).to.equal(YES);
    expect(await f.verify.getDecidingValidators(id)).to.deep.equal([v1.address, v2.address, v3.address]);
    expect(await f.verify.hasVoted(id, false, v3.address)).to.equal(true);
    await expect(f.verify.connect(f.validators[3]).vote(id, YES, E1)).to.be.revertedWithCustomError(f.verify, "InvalidStatus");
  });

  it("voteMany: one transaction votes on several questions, skips ones already decided, and keeps every rule", async function () {
    const f = await verifyFixture();
    const [v1, v2, v3, v4] = f.validators;
    const a = await ask(f, 11), b = await ask(f, 12), c = await ask(f, 13);
    // Three validators agree on question c first, so it leaves voting before v4's batch.
    for (const v of [v1, v2, v3]) await f.verify.connect(v).vote(c, YES, E1);
    await f.verify.connect(v1).voteMany([a, b], [YES, NO], [E1, E2]);
    await f.verify.connect(v2).voteMany([a, b], [YES, NO], [E1, E2]);
    await expect(f.verify.connect(v3).voteMany([a, b], [YES, NO], [E1, E2])).to.emit(f.verify, "ResultProposed");
    // c and a are already proposed: skipped, not refused.
    await expect(f.verify.connect(v4).voteMany([c, a], [YES, YES], [E1, E1])).to.not.be.reverted;
    const d = await ask(f, 14);
    await expect(f.verify.connect(f.outsider).voteMany([d], [YES], [E1])).to.be.revertedWithCustomError(f.verify, "UnauthorizedValidator");
    await f.verify.connect(v1).vote(d, YES, E1);
    await expect(f.verify.connect(v1).voteMany([d], [YES], [E1])).to.be.revertedWithCustomError(f.verify, "DuplicateVote");
    await expect(f.verify.connect(v2).voteMany([d], [YES], [ethers.ZeroHash])).to.be.revertedWithCustomError(f.verify, "InvalidEvidence");
    await expect(f.verify.connect(v2).voteMany([], [], [])).to.be.revertedWithCustomError(f.verify, "InvalidBatch");
    await expect(f.verify.connect(v2).voteMany([d], [YES, NO], [E1])).to.be.revertedWithCustomError(f.verify, "InvalidBatch");
  });

  it("votes match only on the same outcome and the same evidence", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    const [v1, v2, v3] = f.validators;
    await f.verify.connect(v1).vote(id, YES, E1);
    await f.verify.connect(v2).vote(id, YES, E2);
    await f.verify.connect(v3).vote(id, YES, E1);
    expect((await f.verify.getQuestion(id)).status).to.equal(Q.VOTING);
  });

  it("a split that can no longer reach three votes is INVALID at once", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    const [v1, v2, v3, v4, v5] = f.validators;
    await f.verify.connect(v1).vote(id, YES, E1);
    await f.verify.connect(v2).vote(id, YES, E1);
    await f.verify.connect(v3).vote(id, NO, E1);
    await f.verify.connect(v4).vote(id, NO, E1);
    expect((await f.verify.getQuestion(id)).status).to.equal(Q.VOTING, "the fifth vote can still make three");
    await expect(f.verify.connect(v5).vote(id, INVALID, E1)).to.emit(f.verify, "ResultProposed");
    const question = await f.verify.getQuestion(id);
    expect(question.outcome).to.equal(INVALID);
    expect(question.decidedBy).to.equal(BY.SPLIT);
    expect(await f.verify.getDecidingValidators(id)).to.deep.equal([]);
  });

  it("a four-way split is INVALID before the fifth vote", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    const [v1, v2, v3, v4] = f.validators;
    await f.verify.connect(v1).vote(id, YES, E1);
    await f.verify.connect(v2).vote(id, NO, E1);
    await f.verify.connect(v3).vote(id, INVALID, E1);
    await f.verify.connect(v4).vote(id, YES, E2);
    expect((await f.verify.getQuestion(id)).decidedBy).to.equal(BY.SPLIT);
  });

  it("after 48 hours without three matching votes, anyone proposes INVALID", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    await f.verify.connect(f.validators[0]).vote(id, YES, E1);
    await expect(f.verify.connect(f.outsider).expireVoting(id)).to.be.revertedWithCustomError(f.verify, "DeadlineNotReached");
    await time.increase(48 * HOUR);
    await f.verify.connect(f.outsider).expireVoting(id);
    const question = await f.verify.getQuestion(id);
    expect(question.outcome).to.equal(INVALID);
    expect(question.decidedBy).to.equal(BY.VOTING_DEADLINE);
    expect(question.status).to.equal(Q.PROPOSED);
  });

  it("a proposed result becomes final only after its challenge window", async function () {
    const f = await verifyFixture();
    const id = await ask(f, 1, 2 * HOUR);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(id, NO, E1);
    await expect(f.verify.finalize(id)).to.be.revertedWithCustomError(f.verify, "ChallengeWindowActive");
    await time.increase(2 * HOUR);
    await expect(f.verify.connect(f.outsider).finalize(id)).to.emit(f.verify, "ResultFinalized").withArgs(id, NO, E1, BY.VOTES);
    expect((await f.verify.getQuestion(id)).status).to.equal(Q.FINAL);
    await expect(f.verify.finalize(id)).to.be.revertedWithCustomError(f.verify, "InvalidStatus");
  });

  it("only the requester disputes, once, inside the window; validators vote again and a new window starts", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    const [v1, v2, v3, v4, v5] = f.validators;
    for (const v of [v1, v2, v3]) await f.verify.connect(v).vote(id, YES, E1);
    await expect(f.verify.connect(f.outsider).dispute(id, E2)).to.be.revertedWithCustomError(f.verify, "NotRequester");
    await expect(f.verify.connect(f.app).dispute(id, ethers.ZeroHash)).to.be.revertedWithCustomError(f.verify, "InvalidEvidence");
    await f.verify.connect(f.app).dispute(id, E2);
    let question = await f.verify.getQuestion(id);
    expect(question.status).to.equal(Q.DISPUTED);
    expect(question.challengedOutcome).to.equal(YES);
    await expect(f.verify.connect(v1).vote(id, NO, E2)).to.be.revertedWithCustomError(f.verify, "InvalidStatus");

    // Fresh round: earlier votes do not count, and the same validators may vote again.
    await f.verify.connect(v1).voteOnDispute(id, NO, E2);
    await f.verify.connect(v4).voteOnDispute(id, NO, E2);
    await f.verify.connect(v5).voteOnDispute(id, NO, E2);
    question = await f.verify.getQuestion(id);
    expect(question.status).to.equal(Q.PROPOSED);
    expect(question.outcome).to.equal(NO);
    expect(await f.verify.getDecidingValidators(id)).to.deep.equal([v1.address, v4.address, v5.address]);
    await expect(f.verify.connect(f.app).dispute(id, E1)).to.be.revertedWithCustomError(f.verify, "AlreadyDisputed");
    await time.increase(HOUR);
    await f.verify.finalize(id);
    expect((await f.verify.getQuestion(id)).outcome).to.equal(NO);
  });

  it("a dispute after the window is refused", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(id, YES, E1);
    await time.increase(HOUR);
    await expect(f.verify.connect(f.app).dispute(id, E2)).to.be.revertedWithCustomError(f.verify, "ChallengeWindowClosed");
  });

  it("a dispute not decided within 7 days is INVALID and final", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(id, YES, E1);
    await f.verify.connect(f.app).dispute(id, E2);
    await expect(f.verify.timeoutDispute(id)).to.be.revertedWithCustomError(f.verify, "DeadlineNotReached");
    await time.increase(7 * DAY);
    await f.verify.connect(f.outsider).timeoutDispute(id);
    const question = await f.verify.getQuestion(id);
    expect(question.status).to.equal(Q.FINAL);
    expect(question.outcome).to.equal(INVALID);
    expect(question.decidedBy).to.equal(BY.DISPUTE_TIMEOUT);
  });

  it("a replaced seat cannot vote twice, and replacements wait 48 hours", async function () {
    const f = await verifyFixture();
    const id = await ask(f);
    const [v1] = f.validators;
    await f.verify.connect(v1).vote(id, YES, E1);
    await f.verify.announceValidatorReplacement(0, f.newValidator.address);
    await expect(f.verify.applyValidatorReplacement(0)).to.be.revertedWithCustomError(f.verify, "ReplacementNotReady");
    await time.increase(48 * HOUR);
    await f.verify.applyValidatorReplacement(0);
    expect(await f.verify.isValidator(v1.address)).to.equal(false);
    expect(await f.verify.isValidator(f.newValidator.address)).to.equal(true);
    await expect(f.verify.connect(f.newValidator).vote(id, YES, E1)).to.be.revertedWithCustomError(f.verify, "DuplicateVote");
    await expect(f.verify.connect(v1).vote(id, YES, E1)).to.be.revertedWithCustomError(f.verify, "UnauthorizedValidator");
  });

  it("ownership cannot be renounced", async function () {
    const f = await verifyFixture();
    await expect(f.verify.renounceOwnership()).to.be.revertedWithCustomError(f.verify, "OwnershipCannotBeRenounced");
  });
});

// ---------------------------------------------------------------------------------------------- Markets V5

async function marketsFixture() {
  const signers = await ethers.getSigners();
  const [owner, treasury, pool, alice, bob, carol, outsider, v1, v2, v3, v4, v5] = signers;
  const Verify = await ethers.getContractFactory("AssetOracleVerify");
  const verify = await Verify.deploy(owner.address);
  const Token = await ethers.getContractFactory("MockStablecoin");
  const usdt = await Token.deploy("Tether USD", "USDT", 6);
  const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV5");
  const manager = await Manager.deploy(owner.address, treasury.address, pool.address, await verify.getAddress());
  await manager.configureStablecoin(1, await usdt.getAddress(), 6);
  for (const user of [alice, bob, carol]) {
    await usdt.mint(user.address, 100_000_000n);
    await usdt.connect(user).approve(await manager.getAddress(), ethers.MaxUint256);
  }
  const validators = [v1, v2, v3, v4, v5];
  return { owner, treasury, pool, alice, bob, carol, outsider, validators, verify, usdt, manager };
}

type MF = Awaited<ReturnType<typeof marketsFixture>>;

async function connect(f: MF) {
  await f.verify.configureValidators(f.validators.map((v) => v.address) as never);
  await f.verify.setRequester(await f.manager.getAddress(), true);
}

async function openMarket(f: MF, opts: { bond?: bigint; challenge?: number } = {}) {
  if (opts.bond) await f.manager.setDisputeBond(1, opts.bond);
  const closeTime = (await time.latest()) + HOUR;
  await f.manager.createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms the event by the deadline.",
    "https://official.example/result", closeTime, opts.challenge ?? HOUR);
  const id = Number(await f.manager.marketCount());
  return { id, closeTime };
}

async function stakeBoth(f: MF, id: number) {
  await f.manager.connect(f.alice).stake(id, true, 3_000_000n);
  await f.manager.connect(f.bob).stake(id, false, 1_000_000n);
}

async function closeIt(f: MF, id: number, closeTime: number) {
  await time.increaseTo(closeTime);
  await f.manager.closeMarket(id);
  return Number(await f.manager.verifyQuestionId(id));
}

async function owed(f: MF, account: { address: string }) {
  return f.manager.withdrawable(account.address, await f.usdt.getAddress());
}

describe("AssetOracleMarketManagerV5 (results from Asset Oracle Verify)", function () {
  it("refuses new markets until Verify has its validators and accepts this contract", async function () {
    const f = await marketsFixture();
    const closeTime = (await time.latest()) + HOUR;
    const create = () => f.manager.createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms the event by the deadline.", "https://official.example/result", closeTime, HOUR);
    await expect(create()).to.be.revertedWithCustomError(f.manager, "VerifyNotReady");
    await f.verify.configureValidators(f.validators.map((v) => v.address) as never);
    await expect(create()).to.be.revertedWithCustomError(f.manager, "VerifyNotReady");
    await f.verify.setRequester(await f.manager.getAddress(), true);
    await create();
    expect(await f.manager.validatorRosterConfigured()).to.equal(true);
    expect(await f.manager.isValidator(f.validators[0].address)).to.equal(true);
  });

  it("refuses a Verify address that is not a contract", async function () {
    const f = await marketsFixture();
    const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV5");
    await expect(Manager.deploy(f.owner.address, f.treasury.address, f.pool.address, f.outsider.address))
      .to.be.revertedWithCustomError(Manager, "InvalidAddress");
  });

  it("stakeMany takes several picks in one transaction, each an ordinary stake on its own market", async function () {
    const f = await marketsFixture();
    await connect(f);
    const a = await openMarket(f);
    const b = await openMarket(f);
    const c = await openMarket(f);
    const before = await f.usdt.balanceOf(f.alice.address);
    await expect(f.manager.connect(f.alice).stakeMany([a.id, b.id, c.id], [true, false, true], [1_000_000n, 2_000_000n, 1_000_000n]))
      .to.emit(f.manager, "Staked");
    const pa = await f.manager.positions(a.id, f.alice.address);
    const pb = await f.manager.positions(b.id, f.alice.address);
    expect(pa.yes).to.equal(1_000_000n);
    expect(pb.no).to.equal(2_000_000n);
    // Same total as three single stakes (stake plus its trading fee each).
    const fee = await f.manager.tradingFeeBps();
    const due = [1_000_000n, 2_000_000n, 1_000_000n].reduce((sum, amount) => sum + amount + (amount * fee + 9_999n) / 10_000n, 0n);
    expect(before - (await f.usdt.balanceOf(f.alice.address))).to.equal(due);
  });

  it("stakeMany is all or nothing and refuses bad lists", async function () {
    const f = await marketsFixture();
    await connect(f);
    const a = await openMarket(f);
    const before = await f.usdt.balanceOf(f.alice.address);
    await expect(f.manager.connect(f.alice).stakeMany([a.id, 999], [true, true], [1_000_000n, 1_000_000n]))
      .to.be.revertedWithCustomError(f.manager, "MarketNotFound");
    expect(await f.usdt.balanceOf(f.alice.address)).to.equal(before);
    await expect(f.manager.connect(f.alice).stakeMany([], [], [])).to.be.revertedWithCustomError(f.manager, "InvalidMarketParameters");
    await expect(f.manager.connect(f.alice).stakeMany([a.id], [true, false], [1_000_000n])).to.be.revertedWithCustomError(f.manager, "InvalidMarketParameters");
    const eleven = Array.from({ length: 11 }, () => a.id);
    await expect(f.manager.connect(f.alice).stakeMany(eleven, eleven.map(() => true), eleven.map(() => 1_000_000n)))
      .to.be.revertedWithCustomError(f.manager, "InvalidMarketParameters");
    await expect(f.manager.connect(f.validators[0]).stakeMany([a.id], [true], [1_000_000n])).to.be.revertedWithCustomError(f.manager, "ValidatorCannotStake");
  });

  it("validators cannot stake", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id } = await openMarket(f);
    await expect(f.manager.connect(f.validators[0]).stake(id, true, 1_000_000n)).to.be.revertedWithCustomError(f.manager, "ValidatorCannotStake");
  });

  it("closing with both sides asks Verify; three votes, the window, then payouts and the validator fee", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    expect(qid).to.equal(1);
    expect((await f.verify.getQuestion(qid)).ref).to.equal(BigInt(id));

    const [v1, v2, v3] = f.validators;
    for (const v of [v1, v2, v3]) await f.verify.connect(v).vote(qid, YES, E1);
    await expect(f.manager.finalizeMarket(id)).to.be.revertedWithCustomError(f.manager, "ResultNotFinal");
    await time.increase(HOUR);
    await f.manager.connect(f.outsider).finalizeMarket(id); // makes Verify's result final first
    const market = await f.manager.getMarket(id);
    expect(market.status).to.equal(M.SETTLED);
    expect(market.outcome).to.equal(YES);
    expect(market.evidenceHash).to.equal(E1);

    // 3 USDT on YES (won), 1 USDT on NO. The 10% settlement fee is charged on the winners' profit (the 1 USDT
    // losing pool): fee 0.1, so the winner gets the 3 staked plus 0.9 profit.
    const before = await f.usdt.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).claim(id);
    expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(3_900_000n);
    const validatorFee = (100_000n * 1_500n) / 10_000n; // 15% of the fee
    for (const v of [v1, v2, v3]) expect(await owed(f, v)).to.equal(validatorFee / 3n);
    expect(await owed(f, f.validators[3])).to.equal(0n);
    expect(await f.manager.getDecidingValidators(id)).to.deep.equal([v1.address, v2.address, v3.address]);
  });

  it("settlement fee on profit: a winner always gets the stake back plus 90% of the profit", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await stakeBoth(f, id); // alice 3 USDT YES, bob 1 USDT NO
    const qid = await closeIt(f, id, closeTime);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, NO, E1);
    await time.increase(HOUR);
    await f.manager.finalizeMarket(id);
    // NO won: the profit is the 3 USDT losing pool; the fee is 10% of it (0.3), the winner gets 1 + 2.7.
    const before = await f.usdt.balanceOf(f.bob.address);
    await f.manager.connect(f.bob).claim(id);
    expect((await f.usdt.balanceOf(f.bob.address)) - before).to.equal(3_700_000n);
    // The treasury gets 85% of the fee, the validators 15%.
    const fee = 300_000n;
    const validatorShare = (fee * 1_500n) / 10_000n;
    for (const v of f.validators.slice(0, 3)) expect(await owed(f, v)).to.equal(validatorShare / 3n);
  });

  it("a market with one side is refundable at close and never asks Verify", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await f.manager.connect(f.alice).stake(id, true, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.closeMarket(id);
    expect((await f.manager.getMarket(id)).status).to.equal(M.REFUNDABLE);
    expect(await f.manager.verifyQuestionId(id)).to.equal(0n);
    expect(await f.verify.questionCount()).to.equal(0n);
  });

  it("Verify refuses a vote from a validator holding a position (replaced in after staking)", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id } = await openMarket(f);
    await stakeBoth(f, id);
    await f.verify.announceValidatorReplacement(0, f.carol.address);
    await f.manager.connect(f.carol).stake(id, true, 1_000_000n);
    await time.increase(48 * HOUR);
    await f.verify.applyValidatorReplacement(0);
    await f.manager.closeMarket(id);
    const qid = Number(await f.manager.verifyQuestionId(id));
    await expect(f.verify.connect(f.carol).vote(qid, YES, E1)).to.be.revertedWithCustomError(f.verify, "ValidatorHasPosition");
  });

  it("an upheld dispute forfeits the deposit to the treasury", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f, { bond: 2_000_000n });
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await f.usdt.connect(f.bob).approve(await f.manager.getAddress(), ethers.MaxUint256);
    await expect(f.manager.connect(f.outsider).disputeResolution(id, E2)).to.be.revertedWithCustomError(f.manager, "DisputeRequiresParticipant");
    await f.manager.connect(f.bob).disputeResolution(id, E2);
    expect((await f.verify.getQuestion(qid)).status).to.equal(Q.DISPUTED);
    await expect(f.manager.connect(f.alice).disputeResolution(id, E2)).to.be.revertedWithCustomError(f.manager, "AlreadyDisputed");
    const treasuryBefore = await owed(f, f.treasury);
    for (const v of f.validators.slice(2, 5)) await f.verify.connect(v).voteOnDispute(qid, YES, E1);
    await time.increase(HOUR);
    await f.manager.finalizeMarket(id);
    expect((await f.manager.getMarket(id)).outcome).to.equal(YES);
    expect((await owed(f, f.treasury)) - treasuryBefore).to.equal(2_000_000n);
    expect(await owed(f, f.bob)).to.equal(0n);
  });

  it("a dispute that changes the result returns the deposit", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f, { bond: 2_000_000n });
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await f.manager.connect(f.bob).disputeResolution(id, E2);
    for (const v of f.validators.slice(2, 5)) await f.verify.connect(v).voteOnDispute(qid, NO, E2);
    await time.increase(HOUR);
    await f.manager.finalizeMarket(id);
    expect((await f.manager.getMarket(id)).outcome).to.equal(NO);
    expect(await owed(f, f.bob)).to.equal(2_000_000n);
  });

  it("a dispute Verify does not decide in 7 days: INVALID, deposit returned, stakes refunded", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f, { bond: 2_000_000n });
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await f.manager.connect(f.bob).disputeResolution(id, E2);
    await time.increase(7 * DAY);
    await f.manager.finalizeMarket(id); // times out the dispute on Verify first
    const market = await f.manager.getMarket(id);
    expect(market.outcome).to.equal(INVALID);
    expect(await owed(f, f.bob)).to.equal(2_000_000n);
    const before = await f.usdt.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).claim(id);
    expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(3_000_000n);
    expect(await f.manager.getDecidingValidators(id)).to.deep.equal([]);
  });

  it("a split on Verify settles the market as INVALID with no settlement fee", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    const [v1, v2, v3, v4, v5] = f.validators;
    await f.verify.connect(v1).vote(qid, YES, E1);
    await f.verify.connect(v2).vote(qid, YES, E1);
    await f.verify.connect(v3).vote(qid, NO, E1);
    await f.verify.connect(v4).vote(qid, NO, E1);
    await f.verify.connect(v5).vote(qid, INVALID, E1);
    await time.increase(HOUR);
    await f.manager.finalizeMarket(id);
    expect((await f.manager.getMarket(id)).outcome).to.equal(INVALID);
    const before = await f.usdt.balanceOf(f.bob.address);
    await f.manager.connect(f.bob).claim(id);
    expect((await f.usdt.balanceOf(f.bob.address)) - before).to.equal(1_000_000n);
    for (const v of f.validators) expect(await owed(f, v)).to.equal(0n);
  });

  it("safety net: no final result 30 days after close makes the market refundable", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await stakeBoth(f, id);
    await closeIt(f, id, closeTime);
    await expect(f.manager.refundTimedOutMarket(id)).to.be.revertedWithCustomError(f.manager, "ChallengeWindowActive");
    await time.increaseTo(closeTime + 30 * DAY);
    await f.manager.refundTimedOutMarket(id);
    expect((await f.manager.getMarket(id)).status).to.equal(M.REFUNDABLE);
    const before = await f.usdt.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).refundCancelled(id);
    // The trading fee went to the treasury when the market closed with both sides; the stake comes back.
    expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(3_000_000n);
  });

  it("the safety net cannot skip a result that is ready to be final", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, NO, E1);
    await time.increaseTo(closeTime + 30 * DAY);
    await expect(f.manager.refundTimedOutMarket(id)).to.be.revertedWithCustomError(f.manager, "InvalidStatus");
    await f.manager.finalizeMarket(id);
    expect((await f.manager.getMarket(id)).outcome).to.equal(NO);
  });

  it("the safety net cannot override a final result", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await time.increase(HOUR);
    await f.verify.finalize(qid);
    await time.increaseTo(closeTime + 30 * DAY);
    await expect(f.manager.refundTimedOutMarket(id)).to.be.revertedWithCustomError(f.manager, "InvalidStatus");
    await f.manager.finalizeMarket(id);
    expect((await f.manager.getMarket(id)).status).to.equal(M.SETTLED);
  });

  it("only this contract can dispute its questions on Verify", async function () {
    const f = await marketsFixture();
    await connect(f);
    const { id, closeTime } = await openMarket(f);
    await stakeBoth(f, id);
    const qid = await closeIt(f, id, closeTime);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await expect(f.verify.connect(f.bob).dispute(qid, E2)).to.be.revertedWithCustomError(f.verify, "NotRequester");
  });
});
