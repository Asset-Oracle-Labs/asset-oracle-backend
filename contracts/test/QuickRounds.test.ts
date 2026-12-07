// Asset Oracle Quick Rounds: 5-minute BTC up/down rounds settled from prices the bot records at each boundary.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const ROUND = 300;
const DEADLINE = 30 * 60;
const COINBASE = 1, BINANCE = 2, MEDIAN = 3;
const S = { NONE: 0, BETTING: 1, LIVE: 2, AWAITING_PRICE: 3, UP: 4, DOWN: 5, REFUND: 6 };
const USDC = (n: number) => ethers.parseUnits(String(n), 6);
const PRICE = (usd: number) => BigInt(Math.round(usd * 1e8));

async function fixture() {
  const [owner, bot, treasury, alice, bob, carol, outsider] = await ethers.getSigners();
  const Token = await ethers.getContractFactory("MockStablecoin");
  const token = await Token.deploy("Test USDC", "USDC", 6);
  const Quick = await ethers.getContractFactory("QuickRounds");
  const quick = await Quick.deploy(owner.address, await token.getAddress(), bot.address, treasury.address);
  for (const user of [alice, bob, carol, bot]) {
    await token.mint(user.address, USDC(1_000));
    await token.connect(user).approve(await quick.getAddress(), ethers.MaxUint256);
  }
  // The round taking bets now, with plenty of time left in its betting window.
  const now = await time.latest();
  let round = Math.ceil((now + 1) / ROUND) * ROUND + ROUND;
  await time.increaseTo(round - ROUND + 10);
  return { owner, bot, treasury, alice, bob, carol, outsider, token, quick, round };
}

type F = Awaited<ReturnType<typeof fixture>>;

/** Moves past the round's live period and records start and end prices. */
async function settle(f: F, round: number, start: number, end: number, sources: [number, number] = [COINBASE, COINBASE]) {
  await time.increaseTo(round + 90);
  await f.quick.connect(f.bot).recordPrice(round, PRICE(start), sources[0]);
  await time.increaseTo(round + ROUND + 90);
  await f.quick.connect(f.bot).recordPrice(round + ROUND, PRICE(end), sources[1]);
}

describe("QuickRounds", function () {
  it("starts with 1-100 USDC stakes, a 10% fee, and the bot as price recorder", async function () {
    const f = await fixture();
    expect(await f.quick.minStake()).to.equal(USDC(1));
    expect(await f.quick.maxStake()).to.equal(USDC(100));
    expect(await f.quick.feeBps()).to.equal(1_000);
    expect(await f.quick.operator()).to.equal(f.bot.address);
    expect(await f.quick.stateOf(f.round)).to.equal(S.BETTING);
    expect(await f.quick.currentBettingRound()).to.equal(f.round);
  });

  it("takes bets only during the round's 5-minute betting window, within the stake limits, one side per wallet", async function () {
    const f = await fixture();
    await expect(f.quick.connect(f.alice).bet(f.round + 1, true, USDC(5))).to.be.revertedWithCustomError(f.quick, "InvalidRound");
    await expect(f.quick.connect(f.alice).bet(f.round + ROUND, true, USDC(5))).to.be.revertedWithCustomError(f.quick, "BettingClosed");
    await expect(f.quick.connect(f.alice).bet(f.round, true, USDC(0.5))).to.be.revertedWithCustomError(f.quick, "AmountOutOfRange");
    await expect(f.quick.connect(f.alice).bet(f.round, true, USDC(101))).to.be.revertedWithCustomError(f.quick, "AmountOutOfRange");
    await f.quick.connect(f.alice).bet(f.round, true, USDC(60));
    await f.quick.connect(f.alice).bet(f.round, true, USDC(40));
    await expect(f.quick.connect(f.alice).bet(f.round, true, USDC(1))).to.be.revertedWithCustomError(f.quick, "AmountOutOfRange");
    await expect(f.quick.connect(f.alice).bet(f.round, false, USDC(1))).to.be.revertedWithCustomError(f.quick, "OtherSide");
    await expect(f.quick.connect(f.bot).bet(f.round, false, USDC(5))).to.be.revertedWithCustomError(f.quick, "OperatorCannotBet");
    await time.increaseTo(f.round);
    await expect(f.quick.connect(f.bob).bet(f.round, false, USDC(5))).to.be.revertedWithCustomError(f.quick, "BettingClosed");
  });

  it("UP wins when the end price is higher: winners get stake + profit less 10% of the profit", async function () {
    const f = await fixture();
    await f.quick.connect(f.alice).bet(f.round, true, USDC(30));
    await f.quick.connect(f.carol).bet(f.round, true, USDC(10));
    await f.quick.connect(f.bob).bet(f.round, false, USDC(20));
    expect(await f.quick.stateOf(f.round)).to.equal(S.BETTING);
    await time.increaseTo(f.round + 10);
    expect(await f.quick.stateOf(f.round)).to.equal(S.LIVE);
    await settle(f, f.round, 90_000, 90_050);
    expect(await f.quick.stateOf(f.round)).to.equal(S.UP);

    // Alice: 30 + 20*30/40 = 15 profit, fee 1.5 => 43.5. Carol: 10 + 5 - 0.5 = 14.5.
    const before = await f.token.balanceOf(f.alice.address);
    await f.quick.connect(f.alice).claim([f.round]);
    expect((await f.token.balanceOf(f.alice.address)) - before).to.equal(USDC(43.5));
    await f.quick.connect(f.carol).claim([f.round]);
    expect(await f.quick.feesOwed()).to.equal(USDC(2));
    await expect(f.quick.connect(f.bob).claim([f.round])).to.be.revertedWithCustomError(f.quick, "NothingToClaim");
    await expect(f.quick.connect(f.alice).claim([f.round])).to.be.revertedWithCustomError(f.quick, "NothingToClaim");

    await f.quick.connect(f.outsider).withdrawFees();
    expect(await f.token.balanceOf(f.treasury.address)).to.equal(USDC(2));
  });

  it("mainnet's middle-of-three-exchanges price settles a round like any single source", async function () {
    const f = await fixture();
    expect(await f.quick.SOURCE_MEDIAN()).to.equal(MEDIAN);
    await f.quick.connect(f.alice).bet(f.round, true, USDC(10));
    await f.quick.connect(f.bob).bet(f.round, false, USDC(10));
    await time.increaseTo(f.round + ROUND + 30);
    await f.quick.connect(f.bot).recordPrices([f.round, f.round + ROUND], [PRICE(90_000), PRICE(90_050)], [MEDIAN, MEDIAN]);
    expect(await f.quick.stateOf(f.round)).to.equal(S.UP);
  });

  it("DOWN wins when the end price is lower", async function () {
    const f = await fixture();
    await f.quick.connect(f.alice).bet(f.round, true, USDC(10));
    await f.quick.connect(f.bob).bet(f.round, false, USDC(10));
    await settle(f, f.round, 90_000, 89_999.99);
    expect(await f.quick.stateOf(f.round)).to.equal(S.DOWN);
    const before = await f.token.balanceOf(f.bob.address);
    await f.quick.connect(f.bob).claim([f.round]);
    expect((await f.token.balanceOf(f.bob.address)) - before).to.equal(USDC(19)); // 10 + 10 - 1
  });

  it("refunds everyone, with no fee, when the price is unchanged, sources differ, or only one side bet", async function () {
    const f = await fixture();
    await f.quick.connect(f.alice).bet(f.round, true, USDC(10));
    await f.quick.connect(f.bob).bet(f.round, false, USDC(10));
    await settle(f, f.round, 90_000, 90_000);
    expect(await f.quick.stateOf(f.round)).to.equal(S.REFUND);
    await f.quick.connect(f.alice).claim([f.round]);
    await f.quick.connect(f.bob).claim([f.round]);
    expect(await f.token.balanceOf(f.alice.address)).to.equal(USDC(1_000));
    expect(await f.quick.feesOwed()).to.equal(0);

    // Next round: start from Coinbase, end from Binance (the backup) => refund, never a cross-exchange result.
    const next = f.round + 2 * ROUND;
    await f.quick.connect(f.alice).bet(next, true, USDC(10));
    await f.quick.connect(f.bob).bet(next, false, USDC(10));
    await settle(f, next, 90_000, 91_000, [COINBASE, BINANCE]);
    expect(await f.quick.stateOf(next)).to.equal(S.REFUND);

    // One side only: refundable as soon as betting closes.
    const lonely = next + 2 * ROUND;
    await f.quick.connect(f.carol).bet(lonely, true, USDC(10));
    await time.increaseTo(lonely);
    expect(await f.quick.stateOf(lonely)).to.equal(S.REFUND);
    await f.quick.connect(f.carol).claim([lonely]);
    expect(await f.token.balanceOf(f.carol.address)).to.equal(USDC(1_000));
  });

  it("refunds a round whose price was not recorded within 30 minutes, and refuses a late price", async function () {
    const f = await fixture();
    await f.quick.connect(f.alice).bet(f.round, true, USDC(10));
    await f.quick.connect(f.bob).bet(f.round, false, USDC(10));
    await time.increaseTo(f.round + 90);
    await f.quick.connect(f.bot).recordPrice(f.round, PRICE(90_000), COINBASE);
    await time.increaseTo(f.round + ROUND + 60);
    expect(await f.quick.stateOf(f.round)).to.equal(S.AWAITING_PRICE);
    await expect(f.quick.connect(f.alice).claim([f.round])).to.be.revertedWithCustomError(f.quick, "NotSettled");
    await time.increaseTo(f.round + ROUND + DEADLINE);
    expect(await f.quick.stateOf(f.round)).to.equal(S.REFUND);
    await expect(f.quick.connect(f.bot).recordPrice(f.round + ROUND, PRICE(95_000), COINBASE))
      .to.be.revertedWithCustomError(f.quick, "OutsidePriceWindow");
    await f.quick.connect(f.alice).claim([f.round]);
    expect(await f.token.balanceOf(f.alice.address)).to.equal(USDC(1_000));
  });

  it("only the bot records prices, for past boundaries, once each; a batch catches up after a restart", async function () {
    const f = await fixture();
    await time.increaseTo(f.round + 2 * ROUND + 30);
    await expect(f.quick.connect(f.outsider).recordPrice(f.round, PRICE(1), COINBASE)).to.be.revertedWithCustomError(f.quick, "NotOperator");
    await expect(f.quick.connect(f.bot).recordPrice(f.round + 3 * ROUND, PRICE(1), COINBASE)).to.be.revertedWithCustomError(f.quick, "OutsidePriceWindow");
    await expect(f.quick.connect(f.bot).recordPrice(f.round + 7, PRICE(1), COINBASE)).to.be.revertedWithCustomError(f.quick, "InvalidRound");
    await expect(f.quick.connect(f.bot).recordPrice(f.round, 0, COINBASE)).to.be.revertedWithCustomError(f.quick, "InvalidPrice");
    await expect(f.quick.connect(f.bot).recordPrice(f.round, PRICE(1), 9)).to.be.revertedWithCustomError(f.quick, "InvalidPrice");
    await f.quick.connect(f.bot).recordPrices([f.round, f.round + ROUND, f.round + 2 * ROUND], [PRICE(90_000), PRICE(90_100), PRICE(90_200)], [1, 1, 1]);
    await expect(f.quick.connect(f.bot).recordPrice(f.round, PRICE(9), COINBASE)).to.be.revertedWithCustomError(f.quick, "PriceAlreadyRecorded");
    expect((await f.quick.priceAt(f.round + ROUND)).price).to.equal(PRICE(90_100));
  });

  it("pausing stops new bets only; a fee change never touches a round already taking bets", async function () {
    const f = await fixture();
    await f.quick.connect(f.alice).bet(f.round, true, USDC(10));
    await f.quick.connect(f.bob).bet(f.round, false, USDC(10));
    await f.quick.setFeeBps(0);
    await f.quick.setPaused(true);
    await expect(f.quick.connect(f.carol).bet(f.round, true, USDC(10))).to.be.revertedWithCustomError(f.quick, "BetsPaused");
    await settle(f, f.round, 90_000, 90_100);
    await f.quick.connect(f.alice).claim([f.round]); // still pays with the round's 10% fee
    expect(await f.quick.feesOwed()).to.equal(USDC(1));
    await expect(f.quick.setFeeBps(1_001)).to.be.revertedWithCustomError(f.quick, "InvalidFee");
    await expect(f.quick.connect(f.outsider).setPaused(false)).to.be.revertedWithCustomError(f.quick, "OwnableUnauthorizedAccount");
    await expect(f.quick.setStakeLimits(0, 10)).to.be.revertedWithCustomError(f.quick, "AmountOutOfRange");
    await f.quick.setStakeLimits(2, 50);
    expect(await f.quick.maxStake()).to.equal(USDC(50));
  });

  it("ownership moves in two steps", async function () {
    const f = await fixture();
    await f.quick.transferOwnership(f.outsider.address);
    expect(await f.quick.owner()).to.equal(f.owner.address);
    await f.quick.connect(f.outsider).acceptOwnership();
    expect(await f.quick.owner()).to.equal(f.outsider.address);
  });

  it("refuses a price more than 5% away from the boundary before it; the round is then refunded", async function () {
    const f = await fixture();
    await f.quick.connect(f.alice).bet(f.round, true, USDC(10));
    await f.quick.connect(f.bob).bet(f.round, false, USDC(10));
    await time.increaseTo(f.round + 90);
    await f.quick.connect(f.bot).recordPrice(f.round, PRICE(90_000), COINBASE);
    await time.increaseTo(f.round + ROUND + 90);
    await expect(f.quick.connect(f.bot).recordPrice(f.round + ROUND, PRICE(94_501), COINBASE))
      .to.be.revertedWithCustomError(f.quick, "PriceJumpTooLarge");
    await expect(f.quick.connect(f.bot).recordPrice(f.round + ROUND, PRICE(85_499), COINBASE))
      .to.be.revertedWithCustomError(f.quick, "PriceJumpTooLarge");
    // Exactly 5% is still accepted.
    await f.quick.connect(f.bot).recordPrice(f.round + ROUND, PRICE(94_500), COINBASE);
    expect(await f.quick.stateOf(f.round)).to.equal(S.UP);

    // A refused end price leaves the next round without its end price: refunded after 30 minutes.
    const next = f.round + ROUND;
    await time.increaseTo(next + ROUND + 90);
    await expect(f.quick.connect(f.bot).recordPrice(next + ROUND, PRICE(50_000), COINBASE))
      .to.be.revertedWithCustomError(f.quick, "PriceJumpTooLarge");
    // With no price just before it, a boundary has nothing to be compared with (catch-up after a gap).
    await time.increaseTo(next + 3 * ROUND + 90);
    await f.quick.connect(f.bot).recordPrice(next + 3 * ROUND, PRICE(50_000), COINBASE);
  });

  it("a new operator takes over only 48 hours after the owner announces it", async function () {
    const f = await fixture();
    expect(f.quick.interface.getFunction("setOperator")).to.equal(null);
    await expect(f.quick.connect(f.outsider).announceOperator(f.carol.address)).to.be.revertedWithCustomError(f.quick, "OwnableUnauthorizedAccount");
    await expect(f.quick.announceOperator(f.bot.address)).to.be.revertedWithCustomError(f.quick, "InvalidAddress");
    await expect(f.quick.applyOperatorChange()).to.be.revertedWithCustomError(f.quick, "NoPendingOperator");
    await f.quick.announceOperator(f.carol.address);
    expect(await f.quick.pendingOperator()).to.equal(f.carol.address);
    await expect(f.quick.connect(f.outsider).applyOperatorChange()).to.be.revertedWithCustomError(f.quick, "OperatorChangeNotReady");
    expect(await f.quick.operator()).to.equal(f.bot.address);
    await f.quick.cancelOperatorChange();
    await expect(f.quick.cancelOperatorChange()).to.be.revertedWithCustomError(f.quick, "NoPendingOperator");
    await f.quick.announceOperator(f.carol.address);
    await time.increase(48 * 3600);
    await f.quick.connect(f.outsider).applyOperatorChange();
    expect(await f.quick.operator()).to.equal(f.carol.address);
    expect(await f.quick.pendingOperator()).to.equal(ethers.ZeroAddress);
  });
});
