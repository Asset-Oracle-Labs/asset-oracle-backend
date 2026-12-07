// Mainnet extras on Markets V6 (owner's approval, 7 Dec 2026): the position exchange (cash out early, limit orders),
// rolling parlays and free results for other apps.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const HOUR = 3600;
const YES = 1, NO = 2;
const E1 = ethers.id("evidence-1");
const U = (n: number) => BigInt(Math.round(n * 1_000_000));

async function fixture() {
  const [owner, treasury, pool, alice, bob, carol, dave, outsider, v1, v2, v3, v4, v5] = await ethers.getSigners();
  const Verify = await ethers.getContractFactory("AssetOracleVerify");
  const verify = await Verify.deploy(owner.address);
  const Token = await ethers.getContractFactory("MockStablecoin");
  const usdt = await Token.deploy("Tether USD", "USDT", 6);
  const manager = await (await ethers.getContractFactory("AssetOracleMarketManagerV6")).deploy(owner.address, treasury.address, pool.address, await verify.getAddress());
  await manager.configureStablecoin(1, await usdt.getAddress(), 6);
  const validators = [v1, v2, v3, v4, v5];
  await verify.configureValidators(validators.map((v) => v.address) as never);
  await verify.setRequester(await manager.getAddress(), true);
  const exchange = await (await ethers.getContractFactory("AssetOraclePositionExchange")).deploy(owner.address, await manager.getAddress(), await usdt.getAddress(), treasury.address);
  const parlay = await (await ethers.getContractFactory("AssetOracleParlay")).deploy(await manager.getAddress(), await usdt.getAddress());
  const results = await (await ethers.getContractFactory("AssetOracleResults")).deploy(await manager.getAddress());
  for (const user of [alice, bob, carol, dave]) {
    await usdt.mint(user.address, U(10_000));
    for (const spender of [manager, exchange, parlay]) await usdt.connect(user).approve(await spender.getAddress(), ethers.MaxUint256);
  }
  const open = async (hoursFromNow = 1) => {
    const closeTime = (await time.latest()) + hoursFromNow * HOUR;
    await manager.createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms the event by the deadline.", "https://official.example/result", closeTime, HOUR);
    return { id: Number(await manager.marketCount()), closeTime };
  };
  const settle = async (id: number, closeTime: number, outcome: number) => {
    if ((await time.latest()) < closeTime) await time.increaseTo(closeTime);
    await manager.closeMarket(id);
    const qid = Number(await manager.verifyQuestionId(id));
    for (const v of validators.slice(0, 3)) await verify.connect(v).vote(qid, outcome, E1);
    await time.increase(HOUR + 1);
    await verify.finalize(qid);
    await manager.finalizeMarket(id);
  };
  return { owner, treasury, alice, bob, carol, dave, outsider, validators, usdt, manager, exchange, parlay, results, open, settle };
}

describe("AssetOraclePositionExchange (cash out early and limit orders)", function () {
  it("limit sell: the position moves when someone buys; the seller gets the price less 1%; the treasury the 1%", async function () {
    const f = await fixture();
    const m = await f.open();
    await f.manager.connect(f.alice).stake(m.id, true, U(100));
    await f.manager.connect(f.alice).setPositionOperator(await f.exchange.getAddress(), true);
    await f.exchange.connect(f.alice).placeSell(m.id, true, U(100), U(0.6)); // 60 USDT for the lot
    const before = { alice: await f.usdt.balanceOf(f.alice.address), treasury: await f.usdt.balanceOf(f.treasury.address) };
    await f.exchange.connect(f.bob).fillSell(1, U(50));
    expect((await f.manager.positions(m.id, f.bob.address)).yes).to.equal(U(50));
    expect((await f.manager.positions(m.id, f.alice.address)).yes).to.equal(U(50));
    expect((await f.usdt.balanceOf(f.alice.address)) - before.alice).to.equal(U(29.7));
    expect((await f.usdt.balanceOf(f.treasury.address)) - before.treasury).to.equal(U(0.3));
    expect((await f.exchange.orders(1)).amount).to.equal(U(50));
  });

  it("cash out early into a buy order: the buyer's money is held, paid on fill, and the rest refunded on cancel", async function () {
    const f = await fixture();
    const m = await f.open();
    await f.manager.connect(f.alice).stake(m.id, false, U(40));
    await f.exchange.connect(f.bob).placeBuy(m.id, false, U(30), U(0.5)); // deposits 15
    expect(await f.usdt.balanceOf(await f.exchange.getAddress())).to.equal(U(15));
    await expect(f.exchange.connect(f.alice).fillBuy(1, U(20))).to.be.revertedWithCustomError(f.manager, "NotAllowed");
    await f.manager.connect(f.alice).setPositionOperator(await f.exchange.getAddress(), true);
    const before = await f.usdt.balanceOf(f.alice.address);
    await f.exchange.connect(f.alice).fillBuy(1, U(20));
    expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(U(9.9));
    expect((await f.manager.positions(m.id, f.bob.address)).no).to.equal(U(20));
    const bobBefore = await f.usdt.balanceOf(f.bob.address);
    await f.exchange.connect(f.bob).cancel(1);
    expect((await f.usdt.balanceOf(f.bob.address)) - bobBefore).to.equal(U(5));
    expect(await f.usdt.balanceOf(await f.exchange.getAddress())).to.equal(0n);
  });

  it("odd prices never take money from another order: the last fill takes exactly what is left", async function () {
    const f = await fixture();
    const m = await f.open();
    await f.manager.connect(f.alice).stake(m.id, true, U(10));
    await f.manager.connect(f.alice).setPositionOperator(await f.exchange.getAddress(), true);
    await f.exchange.connect(f.bob).placeBuy(m.id, true, 3n, 333_333n);
    await f.exchange.connect(f.carol).placeBuy(m.id, true, U(1), U(0.5));
    await f.exchange.connect(f.alice).fillBuy(1, 1n);
    await f.exchange.connect(f.alice).fillBuy(1, 1n);
    await f.exchange.connect(f.alice).fillBuy(1, 1n);
    expect(await f.usdt.balanceOf(await f.exchange.getAddress())).to.equal(U(0.5), "only carol's deposit is left");
  });

  it("orders stop when the market closes; anyone can return an ended buy order's money", async function () {
    const f = await fixture();
    const m = await f.open();
    await f.exchange.connect(f.bob).placeBuy(m.id, true, U(10), U(0.4));
    await expect(f.exchange.connect(f.outsider).cancelEnded(1)).to.be.revertedWithCustomError(f.exchange, "OrderStillLive");
    await time.increaseTo(m.closeTime);
    await expect(f.exchange.connect(f.alice).placeBuy(m.id, true, U(1), U(0.4))).to.be.revertedWithCustomError(f.exchange, "MarketNotOpen");
    const before = await f.usdt.balanceOf(f.bob.address);
    await f.exchange.connect(f.outsider).cancelEnded(1);
    expect((await f.usdt.balanceOf(f.bob.address)) - before).to.equal(U(4));
  });

  it("refuses bad orders: more than you hold, someone else's order, validators buying, fees over 1%", async function () {
    const f = await fixture();
    const m = await f.open();
    await f.manager.connect(f.alice).stake(m.id, true, U(5));
    await expect(f.exchange.connect(f.alice).placeSell(m.id, true, U(6), U(0.5))).to.be.revertedWithCustomError(f.exchange, "InvalidOrder");
    await f.exchange.connect(f.alice).placeSell(m.id, true, U(5), U(0.5));
    await expect(f.exchange.connect(f.bob).cancel(1)).to.be.revertedWithCustomError(f.exchange, "NotMaker");
    await expect(f.exchange.connect(f.alice).fillSell(1, U(1))).to.be.revertedWithCustomError(f.exchange, "InvalidOrder");
    await expect(f.exchange.connect(f.validators[0]).placeBuy(m.id, true, U(1), U(0.5))).to.be.revertedWithCustomError(f.exchange, "InvalidAddress");
    await expect(f.exchange.setFee(101)).to.be.revertedWithCustomError(f.exchange, "InvalidOrder");
    await expect(f.exchange.connect(f.alice).setFee(0)).to.be.revertedWithCustomError(f.exchange, "OwnableUnauthorizedAccount");
  });
});

describe("AssetOracleParlay (rolling parlays)", function () {
  it("rolls a winning pick's whole payout into the next pick and pays out at the end", async function () {
    const f = await fixture();
    const a = await f.open(1), b = await f.open(10);
    // Others on both sides so each market settles with money on the losing side.
    await f.manager.connect(f.carol).stake(a.id, true, U(100));
    await f.manager.connect(f.dave).stake(a.id, false, U(100));
    await f.manager.connect(f.carol).stake(b.id, true, U(100));
    await f.manager.connect(f.dave).stake(b.id, false, U(100));
    await expect(f.parlay.connect(f.alice).create([b.id, a.id], [true, true], U(10))).to.be.revertedWithCustomError(f.parlay, "InvalidParlay");
    await f.parlay.connect(f.alice).create([a.id, b.id], [true, false], U(10));
    await expect(f.parlay.advance(1)).to.be.revertedWithCustomError(f.parlay, "NotReady");
    await f.settle(a.id, a.closeTime, YES);
    await f.parlay.advance(1);
    const rolled = await f.parlay.parlays(1);
    expect(rolled.current).to.equal(1);
    expect(rolled.amount).to.be.greaterThan(U(10), "pick 1's winnings went into pick 2");
    expect((await f.manager.positions(b.id, await f.parlay.getAddress())).no).to.equal(rolled.amount);
    await f.settle(b.id, b.closeTime, NO);
    await f.parlay.advance(1);
    const done = await f.parlay.parlays(1);
    expect(done.done).to.equal(true);
    const before = await f.usdt.balanceOf(f.alice.address);
    await f.parlay.connect(f.alice).withdraw(1);
    expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(done.payout);
    expect(done.payout).to.be.greaterThan(rolled.amount);
    expect(await f.usdt.balanceOf(await f.parlay.getAddress())).to.be.lessThan(10n, "only rounding dust stays");
  });

  it("one losing pick ends the parlay with nothing", async function () {
    const f = await fixture();
    const a = await f.open(1), b = await f.open(10);
    await f.manager.connect(f.carol).stake(a.id, true, U(100));
    await f.manager.connect(f.dave).stake(a.id, false, U(100));
    await f.parlay.connect(f.alice).create([a.id, b.id], [false, true], U(10));
    await f.settle(a.id, a.closeTime, YES);
    await f.parlay.advance(1);
    const p = await f.parlay.parlays(1);
    expect(p.done).to.equal(true);
    expect(p.payout).to.equal(0n);
    await expect(f.parlay.connect(f.alice).withdraw(1)).to.be.revertedWithCustomError(f.parlay, "NothingToPay");
  });

  it("if the next market has already closed, the parlay ends and pays what it has", async function () {
    const f = await fixture();
    const a = await f.open(1), b = await f.open(1.5);
    await f.manager.connect(f.carol).stake(a.id, true, U(100));
    await f.manager.connect(f.dave).stake(a.id, false, U(100));
    await f.parlay.connect(f.alice).create([a.id, b.id], [true, true], U(10));
    await f.settle(a.id, a.closeTime, YES); // takes past b's close
    await f.parlay.advance(1);
    const p = await f.parlay.parlays(1);
    expect(p.done).to.equal(true);
    expect(p.payout).to.be.greaterThan(U(10));
  });

  it("a one-sided (refunded) pick rolls its refund on", async function () {
    const f = await fixture();
    const a = await f.open(1), b = await f.open(10);
    await f.parlay.connect(f.alice).create([a.id, b.id], [true, true], U(10));
    await time.increaseTo(a.closeTime);
    await f.manager.closeMarket(a.id); // only the parlay staked: refundable
    await f.parlay.advance(1);
    const p = await f.parlay.parlays(1);
    expect(p.current).to.equal(1);
    expect(p.amount).to.be.closeTo(U(10), U(0.01));
  });

  it("validators cannot use parlays", async function () {
    const f = await fixture();
    const a = await f.open(1), b = await f.open(10);
    await expect(f.parlay.connect(f.validators[0]).create([a.id, b.id], [true, true], U(1))).to.be.revertedWithCustomError(f.parlay, "InvalidParlay");
  });
});

describe("AssetOracleResults (free results for other apps)", function () {
  it("reads PENDING, then FINAL with the answer, and VOID for a refunded market", async function () {
    const f = await fixture();
    const a = await f.open(1), b = await f.open(1);
    expect((await f.results.resultOf(a.id)).state).to.equal(0);
    await expect(f.results.isYes(a.id)).to.be.revertedWith("Asset Oracle: no final result");
    await f.manager.connect(f.carol).stake(a.id, true, U(5));
    await f.manager.connect(f.dave).stake(a.id, false, U(5));
    await f.settle(a.id, a.closeTime, NO);
    const r = await f.results.resultOf(a.id);
    expect(r.state).to.equal(1);
    expect(r.yes).to.equal(false);
    expect(r.evidenceHash).to.equal(E1);
    expect(await f.results.isYes(a.id)).to.equal(false);
    await f.manager.closeMarket(b.id);
    expect((await f.results.resultOf(b.id)).state).to.equal(2);
    expect((await f.results.resultsOf([a.id, b.id])).length).to.equal(2);
  });
});
