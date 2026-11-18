// The earlier suites, run against version 4 with the changes the both-sides rule requires.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

/** Version 2 fixes from the November 2026 audit. */
describe("[v4] AssetOracleMarketManager v2 fixes", function () {
  const ONE = 1_000_000n; // one whole 6-decimal token
  const evidence = (v: string) => ethers.keccak256(ethers.toUtf8Bytes(v));

  async function deployFixture() {
    const [owner, creator, resolver, treasury, validatorPool, alice, bob, carol, validator3] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStablecoin");
    const usdc = await Token.deploy("USD Coin Test", "USDC", 6);
    const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV4");
    const manager = await Manager.deploy(owner.address, treasury.address, validatorPool.address);
    await manager.configureStablecoin(0, await usdc.getAddress(), 6);
    await manager.configureValidators([owner.address, resolver.address, validator3.address]);
    await manager.setMarketCreator(creator.address, true);
    for (const user of [alice, bob, carol, creator, validator3]) {
      await usdc.mint(user.address, 1_000n * ONE);
      await usdc.connect(user).approve(await manager.getAddress(), ethers.MaxUint256);
    }
    const token = await usdc.getAddress();
    return { owner, creator, resolver, treasury, validatorPool, alice, bob, carol, validator3, usdc, manager, token };
  }
  type F = Awaited<ReturnType<typeof deployFixture>>;

  async function createMarket(f: F) {
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if the official source confirms the event by the deadline.",
      "https://official.example/result", closeTime, 3600
    );
    return { id: await f.manager.marketCount(), closeTime };
  }

  async function closeAndVote(f: F, id: bigint, closeTime: number, outcome: number) {
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(id);
    await f.manager.connect(f.owner).resolveMarket(id, outcome, evidence("first"));
    await f.manager.connect(f.resolver).resolveMarket(id, outcome, evidence("first"));
  }

  it("stops validators from staking", async function () {
    const f = await deployFixture();
    const { id } = await createMarket(f);
    await expect(f.manager.connect(f.validator3).stake(id, true, 5n * ONE))
      .to.be.revertedWithCustomError(f.manager, "ValidatorCannotStake");
    await f.manager.connect(f.alice).stake(id, true, 5n * ONE);
  });

  it("applies the minimum stake each market was created with", async function () {
    const f = await deployFixture();
    const before = await createMarket(f);
    await f.manager.setMinimumStake(0, 2n * ONE);
    const after = await createMarket(f);
    expect(await f.manager.marketMinimumStake(before.id)).to.equal(0n);
    expect(await f.manager.marketMinimumStake(after.id)).to.equal(2n * ONE);
    await f.manager.connect(f.alice).stake(before.id, true, 1n);
    await expect(f.manager.connect(f.alice).stake(after.id, true, 2n * ONE - 1n))
      .to.be.revertedWithCustomError(f.manager, "StakeBelowMinimum");
    await f.manager.connect(f.alice).stake(after.id, true, 2n * ONE);
  });

  it("bounds the minimum stake and dispute deposit and limits them to the owner", async function () {
    const f = await deployFixture();
    await expect(f.manager.setMinimumStake(0, 1_000n * ONE + 1n)).to.be.revertedWithCustomError(f.manager, "AmountOutOfRange");
    await expect(f.manager.setDisputeBond(0, 1_000n * ONE + 1n)).to.be.revertedWithCustomError(f.manager, "AmountOutOfRange");
    await expect(f.manager.setDisputeBond(1, ONE)).to.be.revertedWithCustomError(f.manager, "InvalidToken");
    await expect(f.manager.connect(f.alice).setDisputeBond(0, ONE)).to.be.reverted;
    await expect(f.manager.setDisputeBond(0, 5n * ONE)).to.emit(f.manager, "DisputeBondUpdated").withArgs(0, 5n * ONE);
  });

  it("rounds the trading fee up so tiny stakes still pay it", async function () {
    const f = await deployFixture();
    const { id } = await createMarket(f);
    await f.manager.connect(f.alice).stake(id, true, 1n);
    expect(await f.manager.tradingFeePaid(id, f.alice.address)).to.equal(1n);
    expect(await f.manager.heldTradingFeeByMarket(id)).to.equal(1n);
  });

  it("credits fees for withdrawal and lets each recipient withdraw once", async function () {
    const f = await deployFixture();
    const { id, closeTime } = await createMarket(f);
    await f.manager.connect(f.alice).stake(id, true, 100n * ONE);
    await f.manager.connect(f.bob).stake(id, false, 100n * ONE);
    await closeAndVote(f, id, closeTime, 1);
    const m = await f.manager.getMarket(id);
    await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
    await f.manager.finalizeMarket(id);
    await f.manager.connect(f.alice).claim(id);

    const treasuryOwed = await f.manager.withdrawable(f.treasury.address, f.token);
    expect(treasuryOwed).to.be.greaterThan(0n);
    expect(await f.usdc.balanceOf(f.treasury.address)).to.equal(0n);
    // The 3 USDC validator share (15% of the 20 USDC settlement fee) is split between the two
    // validators whose votes decided the result; the pool receives nothing.
    expect(await f.manager.getDecidingValidators(id)).to.deep.equal([f.owner.address, f.resolver.address]);
    expect(await f.manager.withdrawable(f.owner.address, f.token)).to.equal(1_500_000n);
    expect(await f.manager.withdrawable(f.resolver.address, f.token)).to.equal(1_500_000n);
    expect(await f.manager.withdrawable(f.validator3.address, f.token)).to.equal(0n);
    expect(await f.manager.withdrawable(f.validatorPool.address, f.token)).to.equal(0n);

    await expect(f.manager.connect(f.treasury).withdraw(f.token))
      .to.emit(f.manager, "Withdrawn").withArgs(f.treasury.address, f.token, treasuryOwed);
    expect(await f.usdc.balanceOf(f.treasury.address)).to.equal(treasuryOwed);
    await expect(f.manager.connect(f.treasury).withdraw(f.token)).to.be.revertedWithCustomError(f.manager, "NothingToClaim");
    // Anyone (for example the bot) can send credited funds on, but only to their owner.
    const ownerBefore = await f.usdc.balanceOf(f.owner.address);
    await f.manager.connect(f.carol).withdrawFor(f.owner.address, f.token);
    expect((await f.usdc.balanceOf(f.owner.address)) - ownerBefore).to.equal(1_500_000n);
    await f.manager.connect(f.carol).withdrawFor(f.resolver.address, f.token);
    // Everything is accounted for: the contract is empty.
    expect(await f.usdc.balanceOf(await f.manager.getAddress())).to.equal(0n);
  });

  it("keeps staking and claims working when the treasury is blacklisted", async function () {
    const f = await deployFixture();
    await f.usdc.setBlocked(f.treasury.address, true);
    const { id, closeTime } = await createMarket(f);
    await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
    await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
    await closeAndVote(f, id, closeTime, 1);
    const m = await f.manager.getMarket(id);
    await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
    await f.manager.finalizeMarket(id);
    await f.manager.connect(f.alice).claim(id);
    await expect(f.manager.connect(f.treasury).withdraw(f.token)).to.be.reverted;
    // The owner can point future fees elsewhere.
    await f.manager.setFeeRecipients(f.carol.address, f.validatorPool.address);
    expect(await f.manager.treasury()).to.equal(f.carol.address);
  });

  it("skips a participant whose payout fails instead of stopping the batch", async function () {
    const f = await deployFixture();
    const { id, closeTime } = await createMarket(f);
    await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
    await f.manager.connect(f.carol).stake(id, true, 10n * ONE);
    await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
    await closeAndVote(f, id, closeTime, 1);
    const m = await f.manager.getMarket(id);
    await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
    await f.manager.finalizeMarket(id);

    await f.usdc.setBlocked(f.alice.address, true);
    const carolBefore = await f.usdc.balanceOf(f.carol.address);
    await expect(f.manager.distributePayouts(id, 0, 10))
      .to.emit(f.manager, "PayoutSkipped").withArgs(id, f.alice.address);
    expect(await f.usdc.balanceOf(f.carol.address)).to.be.greaterThan(carolBefore);
    expect((await f.manager.positions(id, f.alice.address)).claimed).to.equal(false);

    // Once unblocked, the skipped participant claims normally.
    await f.usdc.setBlocked(f.alice.address, false);
    await f.manager.connect(f.alice).claim(id);
    expect((await f.manager.positions(id, f.alice.address)).claimed).to.equal(true);
  });

  it("only the contract itself can call claimForParticipant", async function () {
    const f = await deployFixture();
    await expect(f.manager.connect(f.alice).claimForParticipant(1, f.alice.address))
      .to.be.revertedWithCustomError(f.manager, "OnlySelf");
  });

  describe("dispute deposit", function () {
    async function disputed(f: F, firstOutcome = 1) {
      await f.manager.setDisputeBond(0, 5n * ONE);
      const { id, closeTime } = await createMarket(f);
      await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
      await closeAndVote(f, id, closeTime, firstOutcome);
      const before = await f.usdc.balanceOf(f.bob.address);
      await expect(f.manager.connect(f.bob).disputeResolution(id, evidence("challenge")))
        .to.emit(f.manager, "DisputeBondPaid").withArgs(id, f.bob.address, 5n * ONE);
      expect(before - (await f.usdc.balanceOf(f.bob.address))).to.equal(5n * ONE);
      expect(await f.manager.heldDisputeBondByMarket(id)).to.equal(5n * ONE);
      return id;
    }

    it("is returned when the validators change the result", async function () {
      const f = await deployFixture();
      const id = await disputed(f);
      await f.manager.connect(f.owner).resolveDispute(id, 2, evidence("changed"));
      await expect(f.manager.connect(f.resolver).resolveDispute(id, 2, evidence("changed")))
        .to.emit(f.manager, "DisputeBondReturned").withArgs(id, f.bob.address, 5n * ONE);
      expect(await f.manager.withdrawable(f.bob.address, f.token)).to.equal(5n * ONE);
      expect(await f.manager.heldDisputeBondByMarket(id)).to.equal(0n);
      await f.manager.connect(f.bob).withdraw(f.token);
    });

    it("goes to the treasury when the validators confirm the challenged result", async function () {
      const f = await deployFixture();
      const id = await disputed(f);
      const treasuryBefore = await f.manager.withdrawable(f.treasury.address, f.token);
      await f.manager.connect(f.owner).resolveDispute(id, 1, evidence("confirmed"));
      await expect(f.manager.connect(f.resolver).resolveDispute(id, 1, evidence("confirmed")))
        .to.emit(f.manager, "DisputeBondForfeited").withArgs(id, f.bob.address, 5n * ONE);
      expect(await f.manager.withdrawable(f.treasury.address, f.token)).to.equal(treasuryBefore + 5n * ONE);
      expect(await f.manager.withdrawable(f.bob.address, f.token)).to.equal(0n);
    });

    it("is returned when the validators do not decide in time", async function () {
      const f = await deployFixture();
      const id = await disputed(f);
      await time.increase(7 * 24 * 3600 + 1);
      await expect(f.manager.refundDisputedTimeout(id))
        .to.emit(f.manager, "DisputeBondReturned").withArgs(id, f.bob.address, 5n * ONE);
      expect(await f.manager.withdrawable(f.bob.address, f.token)).to.equal(5n * ONE);
    });

    it("needs an allowance for the deposit", async function () {
      const f = await deployFixture();
      await f.manager.setDisputeBond(0, 5n * ONE);
      const { id, closeTime } = await createMarket(f);
      await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
      await closeAndVote(f, id, closeTime, 1);
      await f.usdc.connect(f.bob).approve(await f.manager.getAddress(), 0n);
      await expect(f.manager.connect(f.bob).disputeResolution(id, evidence("challenge"))).to.be.reverted;
    });

    it("uses the deposit set when the market was created", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await createMarket(f); // created with no deposit
      await f.manager.setDisputeBond(0, 5n * ONE);
      await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
      await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
      await closeAndVote(f, id, closeTime, 1);
      const before = await f.usdc.balanceOf(f.bob.address);
      await f.manager.connect(f.bob).disputeResolution(id, evidence("challenge"));
      expect(await f.usdc.balanceOf(f.bob.address)).to.equal(before);
    });
  });

  it("refuses to renounce ownership", async function () {
    const f = await deployFixture();
    await expect(f.manager.renounceOwnership()).to.be.revertedWithCustomError(f.manager, "OwnershipCannotBeRenounced");
    await expect(f.manager.connect(f.alice).renounceOwnership()).to.be.reverted;
    expect(await f.manager.owner()).to.equal(f.owner.address);
  });
});
