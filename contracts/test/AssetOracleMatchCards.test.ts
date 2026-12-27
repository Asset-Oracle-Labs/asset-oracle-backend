// Asset Oracle Match Cards: one shared pot per match card, one stake per slip, doubling weights, refunds when nobody
// wins. Results come from a real Asset Oracle Verify on the local chain.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const YES = 1, NO = 2, INVALID = 3;
const S = { OPEN: 1, RESOLVING: 2, TALLYING: 3, SETTLED: 4, REFUNDABLE: 5, CANCELLED: 6 };
const R = { PENDING: 0, WON: 1, LOST: 2, REFUNDED: 3 };
const HOUR = 3600, DAY = 24 * HOUR;
const E1 = ethers.id("evidence-1");
const E2 = ethers.id("evidence-2");
const u = (n: string | number) => ethers.parseEther(String(n));
const fee = (stake: bigint) => (stake * 100n + 9_999n) / 10_000n;

async function fixture(tradingFeeBps = 100, settlementFeeBps = 1_000, verifyName = "AssetOracleVerify") {
  const signers = await ethers.getSigners();
  const [owner, creator, treasury, pool, v1, v2, v3, v4, v5, ada, bayo, cem, dan, eve, outsider] = signers;
  const Verify = await ethers.getContractFactory(verifyName);
  const verify = await Verify.deploy(owner.address);
  await verify.configureValidators([v1.address, v2.address, v3.address, v4.address, v5.address]);
  const Token = await ethers.getContractFactory("MockStablecoin");
  const token = await Token.deploy("Test USDT", "USDT", 18);
  const Cards = await ethers.getContractFactory("AssetOracleMatchCards");
  const cards = await Cards.deploy(owner.address, await verify.getAddress(), treasury.address, pool.address, tradingFeeBps, settlementFeeBps);
  await verify.setRequester(await cards.getAddress(), true);
  await cards.configureToken(await token.getAddress(), true, 18, u(1), u(5));
  await cards.setCardCreator(creator.address, true);
  const players = [ada, bayo, cem, dan, eve, outsider];
  for (const p of players) {
    await token.mint(p.address, u(100_000));
    await token.connect(p).approve(await cards.getAddress(), ethers.MaxUint256);
  }
  return { owner, creator, treasury, pool, validators: [v1, v2, v3, v4, v5], ada, bayo, cem, dan, eve, outsider, verify, token, cards };
}
type F = Awaited<ReturnType<typeof fixture>>;

const text = (i: number) => ({
  q: `Question number ${i} about the match`,
  r: `Resolves YES if condition ${i} happens in regular time.`,
  s: "football-data.org",
});

async function openCard(f: F, count = 3, groups?: number[], lockIn = DAY, challenge = 4 * HOUR) {
  const lock = (await time.latest()) + lockIn;
  const t = Array.from({ length: count }, (_, i) => text(i));
  await f.cards.connect(f.creator).createCard(await f.token.getAddress(), lock, challenge);
  const cardId = await f.cards.cardCount();
  const g = groups ?? t.map(() => 0);
  for (let i = 0; i < count; i += 40) {
    const part = t.slice(i, i + 40);
    await f.cards.connect(f.creator).addQuestions(cardId, part.map((x) => x.q), part.map((x) => x.r), part.map((x) => x.s), g.slice(i, i + 40));
  }
  return { cardId, lock };
}

const mask = (indexes: number[]) => indexes.reduce((m, i) => m | (1n << BigInt(i)), 0n);

/** Close the card, vote each picked question with three validators, wait out the window and read the results. */
async function resolveAll(f: F, cardId: bigint, outcomes: Record<number, number>, lock: number) {
  await time.increaseTo(lock);
  await f.cards.closeCard(cardId, 64);
  for (const [index, outcome] of Object.entries(outcomes)) {
    const q = await f.cards.getQuestion(cardId, Number(index));
    if (q.verifyQuestionId === 0n) continue;
    if (outcome === INVALID) continue; // decided by the voting deadline below
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(q.verifyQuestionId, outcome, E1);
  }
  if (Object.values(outcomes).includes(INVALID)) {
    await time.increase(48 * HOUR);
    for (const [index, outcome] of Object.entries(outcomes)) {
      if (outcome !== INVALID) continue;
      const q = await f.cards.getQuestion(cardId, Number(index));
      if (q.verifyQuestionId !== 0n) await f.verify.expireVoting(q.verifyQuestionId);
    }
  }
  await time.increase(4 * HOUR);
  await f.cards.resolveQuestions(cardId, 64);
}

async function payAll(f: F, cardId: bigint) {
  const count = await f.cards.cardSlipCount(cardId);
  await f.cards.distribute(cardId, 0, count);
}

describe("AssetOracleMatchCards", function () {
  it("weights double per pick and stop at 64", async function () {
    const f = await fixture();
    const expected = [0, 1, 2, 4, 8, 16, 32, 64, 64, 64, 64];
    for (let k = 0; k <= 10; k++) expect(await f.cards.weightOf(k)).to.equal(expected[k]);
  });

  it("pays the worked example: stake back, then the losing pot by stake times weight", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 3);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), mask([0]), u(10));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0, 1, 2]), mask([0, 1, 2]), u(10));
    await f.cards.connect(f.cem).placeSlip(cardId, mask([0]), 0, u(480));
    const before = { ada: await f.token.balanceOf(f.ada.address), bayo: await f.token.balanceOf(f.bayo.address) };

    await resolveAll(f, cardId, { 0: YES, 1: YES, 2: YES }, lock);
    expect((await f.cards.getCard(cardId)).status).to.equal(S.TALLYING);
    await f.cards.tally(cardId, 500);
    const t = await f.cards.getTally(cardId);
    expect(t.losingPot).to.equal(u(480));
    expect(t.settlementFee).to.equal(u(48));
    expect(await f.cards.payoutOf(1)).to.equal(u("96.4"));
    expect(await f.cards.payoutOf(2)).to.equal(u("355.6"));
    expect(await f.cards.payoutOf(3)).to.equal(0);

    await payAll(f, cardId);
    expect((await f.token.balanceOf(f.ada.address)) - before.ada).to.equal(u("96.4"));
    expect((await f.token.balanceOf(f.bayo.address)) - before.bayo).to.equal(u("355.6"));
    // Treasury: every trading fee (5) plus 85% of the 48 settlement fee (40.8).
    expect(await f.cards.withdrawable(f.treasury.address, await f.token.getAddress())).to.equal(u("45.8"));
    // Validators: 15% of 48 = 7.2, shared by questions decided (three each here).
    for (const v of f.validators.slice(0, 3)) {
      await f.cards.connect(v).claimValidatorFee(cardId);
      expect(await f.cards.withdrawable(v.address, await f.token.getAddress())).to.equal(u("2.4"));
    }
    await expect(f.cards.connect(f.validators[0]).claimValidatorFee(cardId)).to.be.revertedWithCustomError(f.cards, "NothingToClaim");
    await expect(f.cards.connect(f.validators[3]).claimValidatorFee(cardId)).to.be.revertedWithCustomError(f.cards, "NothingToClaim");
  });

  it("refunds every stake with no settlement fee when nobody wins", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 2);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0, 1]), mask([0, 1]), u(10));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0]), 0, u(20));
    await resolveAll(f, cardId, { 0: YES, 1: NO }, lock); // Ada misses q1, Bayo misses q0
    await f.cards.tally(cardId, 10);
    const card = await f.cards.getCard(cardId);
    expect(card.noWinners).to.equal(true);
    expect(await f.cards.payoutOf(1)).to.equal(u(10));
    expect(await f.cards.payoutOf(2)).to.equal(u(20));
    await payAll(f, cardId);
    expect(await f.cards.withdrawable(f.treasury.address, await f.token.getAddress())).to.equal(fee(u(10)) + fee(u(20)));
    expect(await f.token.balanceOf(await f.cards.getAddress())).to.equal(fee(u(10)) + fee(u(20)));
  });

  it("gives every winner their stake back when nobody lost", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 2);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), mask([0]), u(50));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0, 1]), mask([0, 1]), u(50));
    await resolveAll(f, cardId, { 0: YES, 1: YES }, lock);
    await f.cards.tally(cardId, 10);
    expect(await f.cards.payoutOf(1)).to.equal(u(50));
    expect(await f.cards.payoutOf(2)).to.equal(u(50));
  });

  it("drops an INVALID question from slips, refunds slips with only dropped picks and recounts weights", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 2);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0, 1]), mask([0, 1]), u(10)); // counts as 1 pick after q0 drops
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([1]), mask([1]), u(10));
    await f.cards.connect(f.cem).placeSlip(cardId, mask([0]), 0, u(20)); // only q0: refunded
    await f.cards.connect(f.dan).placeSlip(cardId, mask([1]), 0, u(30)); // loses
    await resolveAll(f, cardId, { 0: INVALID, 1: YES }, lock);
    await f.cards.tally(cardId, 10);
    expect((await f.cards.slips(3)).result).to.equal(R.REFUNDED);
    expect((await f.cards.slips(4)).result).to.equal(R.LOST);
    // Losing pot 30, fee 3, 27 shared by two weight-1 slips of 10.
    expect(await f.cards.payoutOf(1)).to.equal(u("23.5"));
    expect(await f.cards.payoutOf(2)).to.equal(u("23.5"));
    expect(await f.cards.payoutOf(3)).to.equal(u(20));
    expect(await f.cards.payoutOf(4)).to.equal(0);
  });

  it("refunds the whole card, fee included, when every picked question ends INVALID", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 2);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), mask([0]), u(10));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0]), 0, u(10));
    await resolveAll(f, cardId, { 0: INVALID }, lock);
    expect((await f.cards.getCard(cardId)).status).to.equal(S.REFUNDABLE);
    expect(await f.cards.payoutOf(1)).to.equal(u(10) + fee(u(10)));
    await payAll(f, cardId);
    expect(await f.token.balanceOf(await f.cards.getAddress())).to.equal(0);
  });

  it("refunds a card with fewer than two wallets at lock", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 2);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), mask([0]), u(10));
    await f.cards.connect(f.ada).placeSlip(cardId, mask([1]), 0, u(10));
    await time.increaseTo(lock);
    await f.cards.closeCard(cardId, 64);
    expect((await f.cards.getCard(cardId)).status).to.equal(S.REFUNDABLE);
    await payAll(f, cardId);
    expect(await f.token.balanceOf(await f.cards.getAddress())).to.equal(0);
  });

  it("checks every slip: picks, groups, lock time, validators, minimum stake and pause", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 12, [1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const c = f.cards.connect(f.ada);
    await expect(c.placeSlip(cardId, 0, 0, u(1))).to.be.revertedWithCustomError(f.cards, "InvalidPicks");
    await expect(c.placeSlip(cardId, mask([12]), 0, u(1))).to.be.revertedWithCustomError(f.cards, "InvalidPicks");
    await expect(c.placeSlip(cardId, mask([3]), mask([4]), u(1))).to.be.revertedWithCustomError(f.cards, "InvalidPicks");
    await expect(c.placeSlip(cardId, mask([0, 1]), mask([0, 1]), u(1))).to.be.revertedWithCustomError(f.cards, "InvalidPicks");
    await expect(c.placeSlip(cardId, mask([0, 1]), mask([0]), u(1))).to.not.be.reverted; // YES and NO in one group is fine
    await expect(c.placeSlip(cardId, mask([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), 0, u(1))).to.be.revertedWithCustomError(f.cards, "InvalidPicks");
    await expect(c.placeSlip(cardId, mask([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]), 0, u(1))).to.not.be.reverted; // ten picks
    await expect(c.placeSlip(cardId, mask([3]), 0, u("0.5"))).to.be.revertedWithCustomError(f.cards, "StakeBelowMinimum");
    await expect(f.cards.connect(f.validators[0]).placeSlip(cardId, mask([3]), 0, u(1))).to.be.revertedWithCustomError(f.cards, "ValidatorCannotStake");
    await f.cards.setPaused(true);
    await expect(c.placeSlip(cardId, mask([3]), 0, u(1))).to.be.revertedWithCustomError(f.cards, "Paused");
    await f.cards.setPaused(false);
    await time.increaseTo(lock);
    await expect(c.placeSlip(cardId, mask([3]), 0, u(1))).to.be.revertedWithCustomError(f.cards, "CardLocked");
  });

  it("uses the fees it was deployed with: mainnet's 2% on staking and 5% of the losing stakes", async function () {
    const f = await fixture(200, 500);
    expect(await f.cards.TRADING_FEE_BPS()).to.equal(200);
    expect(await f.cards.SETTLEMENT_FEE_BPS()).to.equal(500);
    const { cardId, lock } = await openCard(f, 3);
    const before = await f.token.balanceOf(f.ada.address);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), mask([0]), u(10));
    expect(before - (await f.token.balanceOf(f.ada.address))).to.equal(u("10.2"));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0, 1, 2]), mask([0, 1, 2]), u(10));
    await f.cards.connect(f.cem).placeSlip(cardId, mask([0]), 0, u(480));
    await resolveAll(f, cardId, { 0: YES, 1: YES, 2: YES }, lock);
    await f.cards.tally(cardId, 500);
    const t = await f.cards.getTally(cardId);
    expect(t.losingPot).to.equal(u(480));
    expect(t.settlementFee).to.equal(u(24));
    // 456 shared by stake x weight: Ada 10 x 1, Bayo 10 x 4.
    expect(await f.cards.payoutOf(1)).to.equal(u(10) + u("91.2"));
    expect(await f.cards.payoutOf(2)).to.equal(u(10) + u("364.8"));
    await payAll(f, cardId);
    // Treasury: trading fees (0.2 + 0.2 + 9.6) plus 85% of 24 (20.4).
    expect(await f.cards.withdrawable(f.treasury.address, await f.token.getAddress())).to.equal(u("30.4"));
  });

  it("works with mainnet's Verify V2: the same card settles and pays the same way", async function () {
    const f = await fixture(200, 500, "AssetOracleVerifyV2");
    const { cardId, lock } = await openCard(f, 3);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), mask([0]), u(10));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0, 1, 2]), mask([0, 1, 2]), u(10));
    await f.cards.connect(f.cem).placeSlip(cardId, mask([0]), 0, u(480));
    await resolveAll(f, cardId, { 0: YES, 1: YES, 2: YES }, lock);
    await f.cards.tally(cardId, 500);
    expect((await f.cards.getTally(cardId)).settlementFee).to.equal(u(24));
    await payAll(f, cardId);
    expect((await f.cards.getCard(cardId)).status).to.equal(S.SETTLED);
    expect(await f.cards.payoutOf(2)).to.equal(u(10) + u("364.8"));
  });

  it("refuses fees of zero or above 5% on staking and 20% of the losing stakes", async function () {
    const [owner, treasury, pool] = await ethers.getSigners();
    const verify = await (await ethers.getContractFactory("AssetOracleVerify")).deploy(owner.address);
    const Cards = await ethers.getContractFactory("AssetOracleMatchCards");
    const v = await verify.getAddress();
    for (const [trading, settlement] of [[0, 500], [501, 500], [200, 0], [200, 2_001]]) {
      await expect(Cards.deploy(owner.address, v, treasury.address, pool.address, trading, settlement)).to.be.revertedWithCustomError(Cards, "InvalidParameters");
    }
    await Cards.deploy(owner.address, v, treasury.address, pool.address, 500, 2_000);
  });

  it("takes the exact stake plus the 1% fee, rounded up", async function () {
    const f = await fixture();
    const { cardId } = await openCard(f, 1);
    const before = await f.token.balanceOf(f.ada.address);
    const stake = u(1) + 1n;
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), mask([0]), stake);
    expect(before - (await f.token.balanceOf(f.ada.address))).to.equal(stake + fee(stake));
    expect((await f.cards.slips(1)).tradingFee).to.equal(fee(stake));
  });

  it("only card creators open cards and add questions, with sane parameters, until the first slip", async function () {
    const f = await fixture();
    const lock = (await time.latest()) + DAY;
    const t = text(0);
    const token = await f.token.getAddress();
    await expect(f.cards.connect(f.outsider).createCard(token, lock, 4 * HOUR)).to.be.revertedWithCustomError(f.cards, "NotCardCreator");
    await expect(f.cards.connect(f.creator).createCard(token, lock, 30 * 60)).to.be.revertedWithCustomError(f.cards, "InvalidParameters");
    await expect(f.cards.connect(f.creator).createCard(token, (await time.latest()) - 1, 4 * HOUR)).to.be.revertedWithCustomError(f.cards, "InvalidParameters");
    await expect(f.cards.connect(f.creator).createCard(f.outsider.address, lock, 4 * HOUR)).to.be.revertedWithCustomError(f.cards, "InvalidToken");
    await f.cards.connect(f.creator).createCard(token, lock, 4 * HOUR);
    const id = await f.cards.cardCount();
    await expect(f.cards.connect(f.ada).placeSlip(id, 1, 1, u(1))).to.be.revertedWithCustomError(f.cards, "InvalidPicks");
    await expect(f.cards.connect(f.outsider).addQuestions(id, [t.q], [t.r], [t.s], [0])).to.be.revertedWithCustomError(f.cards, "NotCardCreator");
    await expect(f.cards.connect(f.creator).addQuestions(id, ["short"], [t.r], [t.s], [0])).to.be.revertedWithCustomError(f.cards, "InvalidParameters");
    await expect(f.cards.connect(f.creator).addQuestions(id, [t.q], [t.r], [t.s], [0]))
      .to.emit(f.cards, "QuestionAdded").withArgs(id, 0, 0, t.q, t.r, t.s);
    expect((await f.cards.getQuestion(id, 0)).textHash).to.equal(
      ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["string", "string", "string"], [t.q, t.r, t.s])),
    );
    const many = Array.from({ length: 128 }, () => t);
    await expect(f.cards.connect(f.creator).addQuestions(id, many.map((x) => x.q), many.map((x) => x.r), many.map((x) => x.s), many.map(() => 0)))
      .to.be.revertedWithCustomError(f.cards, "InvalidParameters");
    await f.cards.connect(f.ada).placeSlip(id, 1, 1, u(1));
    await expect(f.cards.connect(f.creator).addQuestions(id, [t.q], [t.r], [t.s], [0])).to.be.revertedWithCustomError(f.cards, "InvalidStatus");
  });

  it("asks Verify in batches, only for picked questions, and tells Verify who holds a slip", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 8);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0, 2, 4]), mask([0]), u(5));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([5, 6]), 0, u(5));
    await expect(f.cards.closeCard(cardId, 2)).to.be.revertedWithCustomError(f.cards, "NotLockedYet");
    await time.increaseTo(lock);
    await f.cards.closeCard(cardId, 2);
    expect((await f.cards.getCard(cardId)).askedCount).to.equal(2);
    await expect(f.cards.resolveQuestions(cardId, 64)).to.be.revertedWithCustomError(f.cards, "InvalidStatus");
    await f.cards.closeCard(cardId, 2);
    await f.cards.closeCard(cardId, 2);
    const card = await f.cards.getCard(cardId);
    expect(card.askedCount).to.equal(5);
    expect(card.askCursor).to.equal(8);
    expect((await f.cards.getQuestion(cardId, 1)).verifyQuestionId).to.equal(0);
    const ref = await f.cards.questionRef(cardId, 2);
    expect(await f.cards.hasPosition(ref, f.ada.address)).to.equal(true);
    expect(await f.cards.hasPosition(ref, f.outsider.address)).to.equal(false);
  });

  it("a slip holder disputes once with a bond; the bond comes back when the result changes", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 1);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), 0, u(10));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0]), mask([0]), u(10));
    await time.increaseTo(lock);
    await f.cards.closeCard(cardId, 64);
    const qid = (await f.cards.getQuestion(cardId, 0)).verifyQuestionId;
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await expect(f.cards.connect(f.outsider).dispute(cardId, 0, E2)).to.be.revertedWithCustomError(f.cards, "NotOnQuestion");
    const before = await f.token.balanceOf(f.ada.address);
    await f.cards.connect(f.ada).dispute(cardId, 0, E2);
    expect(before - (await f.token.balanceOf(f.ada.address))).to.equal(u(5));
    await expect(f.cards.connect(f.bayo).dispute(cardId, 0, E2)).to.be.revertedWithCustomError(f.cards, "AlreadyDisputed");
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).voteOnDispute(qid, NO, E2);
    await time.increase(4 * HOUR);
    await f.cards.resolveQuestions(cardId, 64);
    expect((await f.cards.getQuestion(cardId, 0)).outcome).to.equal(NO);
    expect(await f.cards.withdrawable(f.ada.address, await f.token.getAddress())).to.equal(u(5));
    await f.cards.tally(cardId, 10);
    expect((await f.cards.slips(1)).result).to.equal(R.WON);
  });

  it("keeps the bond when a dispute does not change the result", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 1);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0]), 0, u(10));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([0]), mask([0]), u(10));
    await time.increaseTo(lock);
    await f.cards.closeCard(cardId, 64);
    const qid = (await f.cards.getQuestion(cardId, 0)).verifyQuestionId;
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await f.cards.connect(f.ada).dispute(cardId, 0, E2);
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).voteOnDispute(qid, YES, E1);
    await time.increase(4 * HOUR);
    await f.cards.resolveQuestions(cardId, 64);
    expect(await f.cards.withdrawable(f.ada.address, await f.token.getAddress())).to.equal(0);
  });

  it("owner cancel and the 30-day timeout refund stake and fee", async function () {
    const f = await fixture();
    const a = await openCard(f, 1);
    await f.cards.connect(f.ada).placeSlip(a.cardId, mask([0]), 0, u(10));
    await expect(f.cards.connect(f.outsider).cancelCard(a.cardId, ethers.ZeroHash)).to.be.revertedWithCustomError(f.cards, "OwnableUnauthorizedAccount");
    await f.cards.cancelCard(a.cardId, ethers.id("postponed"));
    expect(await f.cards.payoutOf(1)).to.equal(u(10) + fee(u(10)));
    await f.cards.paySlips([1]);
    await expect(f.cards.paySlips([1])).to.be.revertedWithCustomError(f.cards, "AlreadyPaid");

    const b = await openCard(f, 1);
    await f.cards.connect(f.ada).placeSlip(b.cardId, mask([0]), 0, u(10));
    await f.cards.connect(f.bayo).placeSlip(b.cardId, mask([0]), mask([0]), u(10));
    await time.increaseTo(b.lock);
    await f.cards.closeCard(b.cardId, 64);
    await expect(f.cards.refundTimedOut(b.cardId)).to.be.revertedWithCustomError(f.cards, "NotTimedOut");
    await time.increase(30 * DAY);
    await f.cards.refundTimedOut(b.cardId);
    expect((await f.cards.getCard(b.cardId)).status).to.equal(S.REFUNDABLE);
  });

  it("tallies and pays in small batches without paying twice", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 2);
    const players = [f.ada, f.bayo, f.cem, f.dan, f.eve];
    for (let i = 0; i < 15; i++) {
      const p = players[i % players.length];
      await f.cards.connect(p).placeSlip(cardId, mask([i % 2]), i % 3 === 0 ? mask([i % 2]) : 0n, u(i + 1));
    }
    await resolveAll(f, cardId, { 0: YES, 1: NO }, lock);
    for (let i = 0; i < 15; i++) await f.cards.tally(cardId, 1);
    expect((await f.cards.getCard(cardId)).status).to.equal(S.SETTLED);
    await f.cards.distribute(cardId, 0, 7);
    await f.cards.distribute(cardId, 0, 7); // skips the paid ones
    await f.cards.distribute(cardId, 7, 50);
    expect((await f.cards.getTally(cardId)).paidCount).to.equal(15);
  });

  it("never pays out more than it holds over many random cards", async function () {
    const f = await fixture();
    const players = [f.ada, f.bayo, f.cem, f.dan, f.eve];
    let seed = 7;
    const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    for (let round = 0; round < 6; round++) {
      const count = 2 + rand(5);
      const { cardId, lock } = await openCard(f, count);
      for (let s = 0; s < 10; s++) {
        let picked = 0n, yes = 0n;
        for (let q = 0; q < count; q++) {
          if (rand(2) === 1) { picked |= 1n << BigInt(q); if (rand(2) === 1) yes |= 1n << BigInt(q); }
        }
        if (picked === 0n) picked = 1n;
        yes &= picked;
        await f.cards.connect(players[s % players.length]).placeSlip(cardId, picked, yes, u(1) + BigInt(rand(1_000_000)) * 10n ** 12n);
      }
      const outcomes: Record<number, number> = {};
      for (let q = 0; q < count; q++) outcomes[q] = rand(5) === 0 ? INVALID : rand(2) === 0 ? YES : NO;
      await resolveAll(f, cardId, outcomes, lock);
      const card = await f.cards.getCard(cardId);
      if (card.status === BigInt(S.TALLYING)) await f.cards.tally(cardId, 500);
      await payAll(f, cardId);
      const t = await f.cards.getTally(cardId);
      if (card.status === BigInt(S.TALLYING)) expect(t.paidOut + t.settlementFee).to.be.lte(card.totalStaked);
    }
    // Everything left in the contract is owed to someone: treasury, validators or the reward pool.
    const tokenAddress = await f.token.getAddress();
    const held = await f.token.balanceOf(await f.cards.getAddress());
    let owed = await f.cards.withdrawable(f.treasury.address, tokenAddress);
    owed += await f.cards.withdrawable(f.pool.address, tokenAddress);
    const cardCount = Number(await f.cards.cardCount());
    for (let id = 1; id <= cardCount; id++) owed += (await f.cards.getTally(id)).validatorFee;
    expect(held).to.be.gte(owed - 10n);
    expect(held - owed).to.be.lte(10n * BigInt(cardCount)); // only validator-claim rounding dust
  });

  it("takes a full 128-question card, with picks on the last question", async function () {
    const f = await fixture();
    const { cardId, lock } = await openCard(f, 128);
    await f.cards.connect(f.ada).placeSlip(cardId, mask([0, 127]), mask([0, 127]), u(10));
    await f.cards.connect(f.bayo).placeSlip(cardId, mask([127]), 0, u(10));
    await resolveAll(f, cardId, { 0: YES, 127: YES }, lock);
    await f.cards.tally(cardId, 10);
    expect((await f.cards.slips(1)).result).to.equal(R.WON);
    expect((await f.cards.slips(2)).result).to.equal(R.LOST);
  });

  it("cannot renounce ownership, and only the owner configures it", async function () {
    const f = await fixture();
    await expect(f.cards.renounceOwnership()).to.be.revertedWithCustomError(f.cards, "OwnershipCannotBeRenounced");
    await expect(f.cards.connect(f.outsider).setPaused(true)).to.be.revertedWithCustomError(f.cards, "OwnableUnauthorizedAccount");
    await expect(f.cards.connect(f.outsider).setCardCreator(f.outsider.address, true)).to.be.revertedWithCustomError(f.cards, "OwnableUnauthorizedAccount");
    await expect(f.cards.configureToken(await f.token.getAddress(), true, 6, u(1), u(1))).to.be.revertedWithCustomError(f.cards, "InvalidToken");
  });
});
