import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

/**
 * Version 4 (pre-mainnet audit): both sides must have stakes, trading fees are held until then,
 * refunds can be sent by anyone, and validator rewards follow the wallet that actually voted.
 */
describe("AssetOracleMarketManager v4", function () {
  const ONE = 1_000_000n;
  const FEE = (amount: bigint) => (amount * 100n + 9_999n) / 10_000n; // 1%, rounded up
  const ev = (v: string) => ethers.keccak256(ethers.toUtf8Bytes(v));

  async function deployFixture() {
    const [owner, creator, v2, treasury, pool, alice, bob, carol, v3, outsider] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStablecoin");
    const usdc = await Token.deploy("USD Coin Test", "USDC", 6);
    const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV4");
    const manager = await Manager.deploy(owner.address, treasury.address, pool.address);
    await manager.configureStablecoin(0, await usdc.getAddress(), 6);
    await manager.configureValidators([owner.address, v2.address, v3.address]);
    await manager.setMarketCreator(creator.address, true);
    for (const user of [alice, bob, carol]) {
      await usdc.mint(user.address, 1_000n * ONE);
      await usdc.connect(user).approve(await manager.getAddress(), ethers.MaxUint256);
    }
    return { owner, creator, v2, v3, treasury, pool, alice, bob, carol, outsider, usdc, manager, token: await usdc.getAddress() };
  }
  type F = Awaited<ReturnType<typeof deployFixture>>;

  async function market(f: F, automated = false) {
    const closeTime = (await time.latest()) + 3600;
    const q = "Will the test event happen?";
    const rules = "YES if the official source confirms the event by the deadline.";
    if (automated) await f.manager.connect(f.owner).createAutomatedMarket(0, q, rules, "https://official.example", closeTime, 3600);
    else await f.manager.connect(f.creator).createMarket(0, q, rules, "https://official.example", closeTime, 3600);
    return { id: await f.manager.marketCount(), closeTime };
  }
  const contractBalance = async (f: F) => f.usdc.balanceOf(await f.manager.getAddress());
  const owed = async (f: F, who: { address: string }) => f.manager.withdrawable(who.address, f.token);

  describe("both sides", function () {
    it("closes a market nobody joined without needing a result", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f, true);
      await time.increaseTo(closeTime);
      await expect(f.manager.closeMarket(id)).to.emit(f.manager, "MarketVoided").withArgs(id, 0, 0);
      expect((await f.manager.getMarket(id)).status).to.equal(4); // REFUNDABLE
      await expect(f.manager.connect(f.v2).resolveMarket(id, 1, ev("a"))).to.be.revertedWithCustomError(f.manager, "InvalidStatus");
      await expect(f.manager.distributeRefunds(id, 0, 10)).to.be.revertedWithCustomError(f.manager, "InvalidMarketParameters");
    });

    it("refunds a one-sided market in full, fees included, and anyone can send the refunds", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f);
      await f.manager.connect(f.alice).stake(id, true, 2n * ONE);
      await f.manager.connect(f.bob).stake(id, true, 3n * ONE);
      await time.increaseTo(closeTime);
      await f.manager.closeMarket(id);
      expect((await f.manager.getMarket(id)).status).to.equal(4);
      expect(await f.manager.tradingFeeReleased(id)).to.equal(false);

      const aliceBefore = await f.usdc.balanceOf(f.alice.address);
      const bobBefore = await f.usdc.balanceOf(f.bob.address);
      await f.manager.connect(f.outsider).distributeRefunds(id, 0, 50);
      expect((await f.usdc.balanceOf(f.alice.address)) - aliceBefore).to.equal(2n * ONE + FEE(2n * ONE));
      expect((await f.usdc.balanceOf(f.bob.address)) - bobBefore).to.equal(3n * ONE + FEE(3n * ONE));
      expect(await owed(f, f.treasury)).to.equal(0n);
      expect(await f.manager.heldTradingFeeByMarket(id)).to.equal(0n);
      expect(await contractBalance(f)).to.equal(0n);
      await expect(f.manager.connect(f.alice).refundCancelled(id)).to.be.revertedWithCustomError(f.manager, "AlreadyClaimed");
    });

    it("releases held trading fees to the treasury when both sides are in", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f);
      await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
      expect(await owed(f, f.treasury)).to.equal(0n);
      await time.increaseTo(closeTime);
      await expect(f.manager.closeMarket(id)).to.emit(f.manager, "TradingFeesReleased").withArgs(id, 2n * FEE(10n * ONE));
      expect((await f.manager.getMarket(id)).status).to.equal(1); // CLOSED, waiting for the result
      expect(await owed(f, f.treasury)).to.equal(2n * FEE(10n * ONE));
      expect(await f.manager.heldTradingFeeByMarket(id)).to.equal(0n);

      // A later timeout refunds the stake only: the fee was earned when the market qualified.
      await time.increase(3600);
      await f.manager.refundTimedOutMarket(id);
      const before = await f.usdc.balanceOf(f.alice.address);
      await f.manager.connect(f.outsider).distributeRefunds(id, 0, 50);
      expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(10n * ONE);
    });

    it("applies the per-side minimum each market was created with", async function () {
      const f = await deployFixture();
      await expect(f.manager.connect(f.alice).setMinimumPerSide(0, ONE)).to.be.reverted;
      await expect(f.manager.setMinimumPerSide(0, 1_000n * ONE + 1n)).to.be.revertedWithCustomError(f.manager, "AmountOutOfRange");
      await expect(f.manager.setMinimumPerSide(1, ONE)).to.be.revertedWithCustomError(f.manager, "InvalidToken");

      const before = await market(f);
      await expect(f.manager.setMinimumPerSide(0, 5n * ONE)).to.emit(f.manager, "MinimumPerSideUpdated").withArgs(0, 5n * ONE);
      const short = await market(f);
      const enough = await market(f);
      expect(await f.manager.marketMinimumPerSide(before.id)).to.equal(0n);
      expect(await f.manager.marketMinimumPerSide(short.id)).to.equal(5n * ONE);

      for (const m of [before, short, enough]) {
        await f.manager.connect(f.alice).stake(m.id, true, 5n * ONE);
        await f.manager.connect(f.bob).stake(m.id, false, m.id === enough.id ? 5n * ONE : 4n * ONE);
      }
      await time.increaseTo(enough.closeTime);
      await f.manager.closeMarkets([before.id, short.id, enough.id]);
      expect((await f.manager.getMarket(before.id)).status).to.equal(1); // old market: 0 minimum
      expect((await f.manager.getMarket(short.id)).status).to.equal(4); // NO below 5: refunded
      expect((await f.manager.getMarket(enough.id)).status).to.equal(1);
    });

    it("refunds a cancelled market's fees too", async function () {
      const f = await deployFixture();
      const { id } = await market(f);
      await f.manager.connect(f.alice).stake(id, true, 4n * ONE);
      await f.manager.cancelMarket(id, ev("cancel"));
      const before = await f.usdc.balanceOf(f.alice.address);
      await f.manager.connect(f.carol).distributeRefunds(id, 0, 1);
      expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(4n * ONE + FEE(4n * ONE));
      expect(await contractBalance(f)).to.equal(0n);
    });

    it("guards refund calls", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f);
      await f.manager.connect(f.alice).stake(id, true, ONE);
      await f.manager.connect(f.carol).stake(id, true, ONE);
      await expect(f.manager.distributeRefunds(id, 0, 50)).to.be.revertedWithCustomError(f.manager, "InvalidStatus");
      await expect(f.manager.connect(f.alice).refundCancelled(id)).to.be.revertedWithCustomError(f.manager, "InvalidStatus");
      await time.increaseTo(closeTime);
      await f.manager.closeMarket(id);
      await expect(f.manager.connect(f.bob).refundCancelled(id)).to.be.revertedWithCustomError(f.manager, "NothingToClaim");
      await expect(f.manager.connect(f.alice).refundForParticipant(id, f.alice.address)).to.be.revertedWithCustomError(f.manager, "OnlySelf");
      await expect(f.manager.distributeRefunds(id, 0, 0)).to.be.revertedWithCustomError(f.manager, "InvalidMarketParameters");
      await expect(f.manager.distributeRefunds(id, 0, 51)).to.be.revertedWithCustomError(f.manager, "InvalidMarketParameters");

      // A participant whose transfer fails is skipped, and refunded once it works again.
      await f.usdc.setBlocked(f.alice.address, true);
      await expect(f.manager.distributeRefunds(id, 0, 50)).to.emit(f.manager, "PayoutSkipped").withArgs(id, f.alice.address);
      expect((await f.manager.positions(id, f.carol.address)).claimed).to.equal(true);
      await f.usdc.setBlocked(f.alice.address, false);
      await f.manager.distributeRefunds(id, 0, 50);
      expect(await contractBalance(f)).to.equal(0n);
    });
  });

  describe("validator rewards follow the actual voter", function () {
    it("pays the wallet that voted even if its seat is replaced before the result", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f);
      await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
      await time.increaseTo(closeTime);
      await f.manager.closeMarket(id);
      await f.manager.connect(f.v3).resolveMarket(id, 1, ev("a")); // seat 3, first of 2 votes

      await f.manager.announceValidatorReplacement(2, f.outsider.address);
      await time.increase(48 * 3600);
      await f.manager.applyValidatorReplacement(2);

      await f.manager.connect(f.owner).resolveMarket(id, 1, ev("a")); // seat 1 completes it
      expect(await f.manager.getDecidingValidators(id)).to.deep.equal([f.owner.address, f.v3.address]);
      expect(await f.manager.hasVoted(id, f.v3.address)).to.equal(true); // the original voter
      expect(await f.manager.hasVoted(id, f.outsider.address)).to.equal(true); // its seat cannot vote again
      expect(await f.manager.hasVoted(id, f.v2.address)).to.equal(false);

      const m = await f.manager.getMarket(id);
      await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
      await f.manager.finalizeMarket(id);
      await f.manager.connect(f.alice).claim(id);
      // 10% of 20 USDC = 2 USDC fee; 15% = 0.3 USDC, split between the two wallets that voted.
      expect(await owed(f, f.v3)).to.equal(150_000n);
      expect(await owed(f, f.owner)).to.equal(150_000n);
      expect(await owed(f, f.outsider)).to.equal(0n);
    });

    it("records the dispute voters the same way", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f, true);
      await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
      await time.increaseTo(closeTime);
      await f.manager.closeMarket(id);
      await f.manager.connect(f.owner).resolveMarket(id, 1, ev("wrong"));
      await f.manager.connect(f.v3).resolveMarket(id, 1, ev("wrong"));
      await f.manager.connect(f.bob).disputeResolution(id, ev("challenge"));
      await f.manager.connect(f.v2).resolveDispute(id, 2, ev("right"));

      await f.manager.announceValidatorReplacement(1, f.carol.address);
      await time.increase(48 * 3600);
      await f.manager.applyValidatorReplacement(1);

      await f.manager.connect(f.v3).resolveDispute(id, 2, ev("right"));
      expect(await f.manager.getDecidingValidators(id)).to.deep.equal([f.v2.address, f.v3.address]);
      expect(await f.manager.hasVotedOnDispute(id, f.v2.address)).to.equal(true);
      expect(await f.manager.hasVotedOnDispute(id, f.carol.address)).to.equal(true); // seat 2 already voted
      expect(await f.manager.hasVotedOnDispute(id, f.owner.address)).to.equal(false);
    });
  });

  describe("winners never get back less than they staked (mainnet audit)", function () {
    async function settleYes(f: F, id: bigint, closeTime: number) {
      await time.increaseTo(closeTime);
      await f.manager.closeMarket(id);
      await f.manager.connect(f.owner).resolveMarket(id, 1, ev("a"));
      await f.manager.connect(f.v2).resolveMarket(id, 1, ev("a"));
      const m = await f.manager.getMarket(id);
      await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
      await f.manager.finalizeMarket(id);
    }

    it("caps the settlement fee at the losing side's pool", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f);
      await f.manager.connect(f.alice).stake(id, true, 900n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 1n * ONE);
      await settleYes(f, id, closeTime);
      const before = await f.usdc.balanceOf(f.alice.address);
      await f.manager.connect(f.alice).claim(id);
      // 10% of 901 would be 90.1 USDC; the losing pool is only 1 USDC, so that is the whole fee.
      expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(900n * ONE);
      await f.manager.connect(f.bob).claim(id);
      // Validators share 15% of the 1 USDC fee; the treasury gets the rest plus the trading fees.
      expect((await owed(f, f.owner)) + (await owed(f, f.v2)) + (await owed(f, f.pool))).to.equal(150_000n);
      expect(await owed(f, f.treasury)).to.equal(850_000n + FEE(900n * ONE) + FEE(1n * ONE));
      for (const who of [f.treasury, f.owner, f.v2]) await f.manager.withdrawFor(who.address, f.token);
      expect(await contractBalance(f)).to.equal(0n);
    });

    it("keeps the full 10% fee when the losing side covers it", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await market(f);
      await f.manager.connect(f.alice).stake(id, true, 90n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
      await settleYes(f, id, closeTime);
      const before = await f.usdc.balanceOf(f.alice.address);
      await f.manager.connect(f.alice).claim(id);
      expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(90n * ONE); // 100 - 10% fee
    });

    it("never pays a winner less than the stake across lopsided pools", async function () {
      for (const losing of [1n, 3n, 7n, 11n]) {
        const f = await deployFixture();
        const { id, closeTime } = await market(f);
        await f.manager.connect(f.alice).stake(id, true, 60n * ONE + 7n);
        await f.manager.connect(f.carol).stake(id, true, 40n * ONE + 3n);
        await f.manager.connect(f.bob).stake(id, false, losing * ONE);
        await settleYes(f, id, closeTime);
        for (const [who, staked] of [[f.alice, 60n * ONE + 7n], [f.carol, 40n * ONE + 3n]] as const) {
          const before = await f.usdc.balanceOf(who.address);
          await f.manager.connect(who).claim(id);
          expect((await f.usdc.balanceOf(who.address)) - before).to.be.gte(staked);
        }
        await f.manager.connect(f.bob).claim(id);
        for (const who of [f.treasury, f.owner, f.v2]) {
          if ((await owed(f, who)) > 0n) await f.manager.withdrawFor(who.address, f.token);
        }
        if ((await owed(f, f.pool)) > 0n) await f.manager.withdrawFor(f.pool.address, f.token);
        expect(await contractBalance(f)).to.equal(0n);
      }
    });
  });

  it("keeps every token accounted for across a full market", async function () {
    const f = await deployFixture();
    const { id, closeTime } = await market(f);
    await f.manager.connect(f.alice).stake(id, true, 7n * ONE + 3n);
    await f.manager.connect(f.carol).stake(id, true, 1n);
    await f.manager.connect(f.bob).stake(id, false, 11n * ONE + 5n);
    await time.increaseTo(closeTime);
    await f.manager.closeMarket(id);
    await f.manager.connect(f.owner).resolveMarket(id, 2, ev("a"));
    await f.manager.connect(f.v2).resolveMarket(id, 2, ev("a"));
    const m = await f.manager.getMarket(id);
    await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
    await f.manager.finalizeMarket(id);
    await f.manager.distributePayouts(id, 0, 50);
    for (const who of [f.treasury, f.owner, f.v2]) {
      if ((await owed(f, who)) > 0n) await f.manager.withdrawFor(who.address, f.token);
    }
    if ((await owed(f, f.pool)) > 0n) await f.manager.withdrawFor(f.pool.address, f.token);
    expect(await contractBalance(f)).to.equal(0n);
  });
});
