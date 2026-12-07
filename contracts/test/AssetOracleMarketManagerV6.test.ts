// Asset Oracle Markets V6 (mainnet): V5 plus creator fee sharing and transferable positions (owner's approval,
// 7 Dec 2026). V5's own behaviour is covered by AssetOracleVerifyAndV5.test.ts; these tests cover what V6 adds.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const HOUR = 3600;
const YES = 1;
const E1 = ethers.id("evidence-1");

async function fixture() {
  const [owner, treasury, pool, alice, bob, carol, creator, outsider, v1, v2, v3, v4, v5] = await ethers.getSigners();
  const Verify = await ethers.getContractFactory("AssetOracleVerify");
  const verify = await Verify.deploy(owner.address);
  const Token = await ethers.getContractFactory("MockStablecoin");
  const usdt = await Token.deploy("Tether USD", "USDT", 6);
  const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV6");
  const manager = await Manager.deploy(owner.address, treasury.address, pool.address, await verify.getAddress());
  await manager.configureStablecoin(1, await usdt.getAddress(), 6);
  for (const user of [alice, bob, carol]) {
    await usdt.mint(user.address, 100_000_000n);
    await usdt.connect(user).approve(await manager.getAddress(), ethers.MaxUint256);
  }
  const validators = [v1, v2, v3, v4, v5];
  await verify.configureValidators(validators.map((v) => v.address) as never);
  await verify.setRequester(await manager.getAddress(), true);
  const closeTime = (await time.latest()) + HOUR;
  await manager.createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms the event by the deadline.",
    "https://official.example/result", closeTime, HOUR);
  const id = Number(await manager.marketCount());
  const owed = async (who: { address: string }) => manager.withdrawable(who.address, await usdt.getAddress());
  return { owner, treasury, pool, alice, bob, carol, creator, outsider, validators, verify, usdt, manager, id, closeTime, owed };
}

describe("AssetOracleMarketManagerV6", function () {
  it("stays under the 24 KB contract size limit", async function () {
    const { artifacts } = await import("hardhat");
    for (const name of ["AssetOracleMarketManagerV6", "AssetOraclePositionExchange", "AssetOracleParlay", "AssetOracleResults"]) {
      const artifact = await artifacts.readArtifact(name);
      const runtime = (artifact.deployedBytecode.length - 2) / 2;
      console.log(`      ${name}: ${runtime} bytes (limit 24576)`);
      expect(runtime, name).to.be.lessThanOrEqual(24_576);
    }
  });

  it("pays the creator 20% of the trading fee and the treasury the rest when the market closes with both sides", async function () {
    const f = await fixture();
    await expect(f.manager.connect(f.outsider).setFeeCreator(f.id, f.creator.address)).to.be.revertedWithCustomError(f.manager, "NotAllowed");
    await expect(f.manager.connect(f.outsider).createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms the event by the deadline.", "https://official.example/result", f.closeTime, HOUR))
      .to.be.revertedWithCustomError(f.manager, "NotAllowed");
    expect(await f.manager.hasRole(await f.manager.MARKET_CREATOR_ROLE(), f.owner.address)).to.equal(true);
    await expect(f.manager.setFeeCreator(f.id, f.validators[0].address)).to.be.revertedWithCustomError(f.manager, "InvalidAddress");
    await expect(f.manager.setFeeCreator(f.id, f.creator.address)).to.emit(f.manager, "FeeCreatorSet").withArgs(f.id, f.creator.address);
    await expect(f.manager.setFeeCreator(f.id, f.alice.address)).to.be.revertedWithCustomError(f.manager, "InvalidStatus");
    await f.manager.connect(f.alice).stake(f.id, true, 30_000_000n); // fee 300_000
    await f.manager.connect(f.bob).stake(f.id, false, 10_000_000n); // fee 100_000
    await time.increaseTo(f.closeTime);
    await expect(f.manager.closeMarket(f.id)).to.emit(f.manager, "CreatorFeePaid").withArgs(f.id, f.creator.address, 80_000n);
    expect(await f.owed(f.creator)).to.equal(80_000n);
    expect(await f.owed(f.treasury)).to.equal(320_000n);
  });

  it("without a creator, the whole trading fee goes to the treasury (as V5)", async function () {
    const f = await fixture();
    await f.manager.connect(f.alice).stake(f.id, true, 30_000_000n);
    await f.manager.connect(f.bob).stake(f.id, false, 10_000_000n);
    await time.increaseTo(f.closeTime);
    await f.manager.closeMarket(f.id);
    expect(await f.owed(f.treasury)).to.equal(400_000n);
  });

  it("a creator can only be named before anyone stakes", async function () {
    const f = await fixture();
    await f.manager.connect(f.alice).stake(f.id, true, 2_000_000n);
    await expect(f.manager.setFeeCreator(f.id, f.creator.address)).to.be.revertedWithCustomError(f.manager, "InvalidStatus");
  });

  it("moves part of a position to another wallet while open; the new holder is paid at settlement", async function () {
    const f = await fixture();
    await f.manager.connect(f.alice).stake(f.id, true, 30_000_000n);
    await f.manager.connect(f.bob).stake(f.id, false, 10_000_000n);
    await expect(f.manager.connect(f.outsider).transferPosition(f.alice.address, f.id, true, 1n, f.carol.address))
      .to.be.revertedWithCustomError(f.manager, "NotAllowed");
    await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 30_000_001n, f.carol.address))
      .to.be.revertedWithCustomError(f.manager, "AmountOutOfRange");
    await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 10_000_000n, f.validators[0].address))
      .to.be.revertedWithCustomError(f.manager, "ValidatorCannotStake");
    await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 10_000_000n, f.carol.address))
      .to.emit(f.manager, "PositionTransferred").withArgs(f.id, f.alice.address, f.carol.address, true, 10_000_000n);
    expect((await f.manager.positions(f.id, f.alice.address)).yes).to.equal(20_000_000n);
    expect((await f.manager.positions(f.id, f.carol.address)).yes).to.equal(10_000_000n);
    const market = await f.manager.getMarket(f.id);
    expect(market.totalYes).to.equal(30_000_000n);

    await time.increaseTo(f.closeTime);
    await f.manager.closeMarket(f.id);
    const qid = Number(await f.manager.verifyQuestionId(f.id));
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await time.increase(HOUR + 1);
    await f.verify.finalize(qid);
    await f.manager.finalizeMarket(f.id);
    const b = { carol: await f.usdt.balanceOf(f.carol.address), alice: await f.usdt.balanceOf(f.alice.address) };
    await f.manager.connect(f.carol).claim(f.id);
    await f.manager.connect(f.alice).claim(f.id);
    await f.manager.connect(f.bob).claim(f.id);
    const carol = (await f.usdt.balanceOf(f.carol.address)) - b.carol, alice = (await f.usdt.balanceOf(f.alice.address)) - b.alice;
    expect(carol).to.be.greaterThan(10_000_000n);
    expect(alice).to.equal(carol * 2n, "same side, payout follows the position");
    await expect(f.manager.connect(f.outsider).claim(f.id)).to.be.revertedWithCustomError(f.manager, "NothingToClaim");
  });

  it("an approved operator can move a holder's position; approval can be withdrawn", async function () {
    const f = await fixture();
    await f.manager.connect(f.alice).stake(f.id, false, 5_000_000n);
    await f.manager.connect(f.alice).setPositionOperator(f.outsider.address, true);
    await f.manager.connect(f.outsider).transferPosition(f.alice.address, f.id, false, 2_000_000n, f.bob.address);
    expect((await f.manager.positions(f.id, f.bob.address)).no).to.equal(2_000_000n);
    await f.manager.connect(f.alice).setPositionOperator(f.outsider.address, false);
    await expect(f.manager.connect(f.outsider).transferPosition(f.alice.address, f.id, false, 1n, f.bob.address))
      .to.be.revertedWithCustomError(f.manager, "NotAllowed");
  });

  it("a wallet that moved its whole position away is counted as claimed, so the market's accounting completes", async function () {
    const f = await fixture();
    await f.manager.connect(f.alice).stake(f.id, true, 6_000_000n);
    await f.manager.connect(f.bob).stake(f.id, false, 2_000_000n);
    await f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 6_000_000n, f.carol.address);
    await time.increaseTo(f.closeTime);
    await f.manager.closeMarket(f.id);
    const qid = Number(await f.manager.verifyQuestionId(f.id));
    for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
    await time.increase(HOUR + 1);
    await f.verify.finalize(qid);
    await f.manager.finalizeMarket(f.id);
    await f.manager.connect(f.alice).claim(f.id);
    await f.manager.connect(f.carol).claim(f.id);
    await f.manager.connect(f.bob).claim(f.id);
    expect(await f.manager.claimCountByMarket(f.id)).to.equal(await f.manager.participantCountByMarket(f.id));
  });

  it("no transfers after close time or while paused", async function () {
    const f = await fixture();
    await f.manager.connect(f.alice).stake(f.id, true, 5_000_000n);
    await f.manager.setPaused(true);
    await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 1n, f.bob.address))
      .to.be.revertedWithCustomError(f.manager, "Paused");
    await f.manager.setPaused(false);
    await time.increaseTo(f.closeTime);
    await expect(f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 1n, f.bob.address))
      .to.be.revertedWithCustomError(f.manager, "MarketNotOpen");
  });

  it("a cancelled market refunds the stake to the current holder and the trading fee to the wallet that paid it", async function () {
    const f = await fixture();
    await f.manager.connect(f.alice).stake(f.id, true, 10_000_000n); // fee 100_000, only one side
    await f.manager.connect(f.alice).transferPosition(f.alice.address, f.id, true, 10_000_000n, f.carol.address);
    await time.increaseTo(f.closeTime);
    await f.manager.closeMarket(f.id); // one side only: refundable
    const before = { carol: await f.usdt.balanceOf(f.carol.address), alice: await f.usdt.balanceOf(f.alice.address) };
    await f.manager.connect(f.carol).refundCancelled(f.id);
    await f.manager.connect(f.alice).refundCancelled(f.id);
    expect((await f.usdt.balanceOf(f.carol.address)) - before.carol).to.equal(10_000_000n);
    expect((await f.usdt.balanceOf(f.alice.address)) - before.alice).to.equal(100_000n);
    expect(await f.manager.heldTradingFeeByMarket(f.id)).to.equal(0n);
  });
});
