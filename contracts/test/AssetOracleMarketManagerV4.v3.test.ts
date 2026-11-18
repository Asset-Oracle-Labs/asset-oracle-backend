// The earlier suites, run against version 4 with the changes the both-sides rule requires.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

/** Version 3: pause, validator replacement, validator votes and rewards, batches. Since the mainnet audit, automated markets need 2 of 3 too. */
describe("[v4] AssetOracleMarketManager v3", function () {
  const ONE = 1_000_000n;
  const ev = (v: string) => ethers.keccak256(ethers.toUtf8Bytes(v));

  async function deployFixture() {
    const [owner, creator, v2, treasury, pool, alice, bob, carol, v3, newValidator] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStablecoin");
    const usdc = await Token.deploy("USD Coin Test", "USDC", 6);
    const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV4");
    const manager = await Manager.deploy(owner.address, treasury.address, pool.address);
    await manager.configureStablecoin(0, await usdc.getAddress(), 6);
    await manager.configureValidators([owner.address, v2.address, v3.address]);
    await manager.setMarketCreator(creator.address, true);
    for (const user of [alice, bob, carol, newValidator]) {
      await usdc.mint(user.address, 1_000n * ONE);
      await usdc.connect(user).approve(await manager.getAddress(), ethers.MaxUint256);
    }
    return { owner, creator, v2, v3, treasury, pool, alice, bob, carol, newValidator, usdc, manager, token: await usdc.getAddress() };
  }
  type F = Awaited<ReturnType<typeof deployFixture>>;

  const Q = "Will the test event happen?";
  const RULES = "YES if the official source confirms the event by the deadline.";
  async function manual(f: F) {
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, Q, RULES, "https://official.example", closeTime, 3600);
    return { id: await f.manager.marketCount(), closeTime };
  }
  async function automated(f: F) {
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.owner).createAutomatedMarket(0, Q, RULES, "https://official.example", closeTime, 3600);
    return { id: await f.manager.marketCount(), closeTime };
  }
  async function stakeBoth(f: F, id: bigint) {
    await f.manager.connect(f.alice).stake(id, true, 10n * ONE);
    await f.manager.connect(f.bob).stake(id, false, 10n * ONE);
  }
  async function close(f: F, id: bigint, closeTime: number) {
    await time.increaseTo(closeTime);
    await f.manager.closeMarket(id);
  }

  describe("validator votes", function () {
    it("needs 2 matching votes on manual markets", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await manual(f);
      await stakeBoth(f, id);
      await close(f, id, closeTime);
      await f.manager.connect(f.owner).resolveMarket(id, 1, ev("a"));
      expect((await f.manager.getMarket(id)).status).to.equal(1); // still CLOSED
      await f.manager.connect(f.v2).resolveMarket(id, 1, ev("a"));
      expect((await f.manager.getMarket(id)).status).to.equal(2);
      expect(await f.manager.hasVoted(id, f.owner.address)).to.equal(true);
      expect(await f.manager.hasVoted(id, f.v3.address)).to.equal(false);
    });

    it("needs 2 matching votes on automated markets too, and those two share the validator fee", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await automated(f);
      await stakeBoth(f, id);
      await close(f, id, closeTime);
      await f.manager.connect(f.v3).resolveMarket(id, 1, ev("price"));
      expect((await f.manager.getMarket(id)).status).to.equal(1); // one validator alone decides nothing
      await f.manager.connect(f.owner).resolveMarket(id, 1, ev("price"));
      const m = await f.manager.getMarket(id);
      expect(m.status).to.equal(2);
      expect(await f.manager.getDecidingValidators(id)).to.deep.equal([f.owner.address, f.v3.address]);
      await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
      await f.manager.finalizeMarket(id);
      await f.manager.connect(f.alice).claim(id);
      // 10% of 20 USDC = 2 USDC fee; 15% = 0.3 USDC, split between the two deciding validators.
      expect(await f.manager.withdrawable(f.v3.address, f.token)).to.equal(150_000n);
      expect(await f.manager.withdrawable(f.owner.address, f.token)).to.equal(150_000n);
      expect(await f.manager.withdrawable(f.v2.address, f.token)).to.equal(0n);
      expect(await f.manager.withdrawable(f.pool.address, f.token)).to.equal(0n);
    });

    it("still needs 2 of 3 to settle a dispute on an automated market, and rewards those two", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await automated(f);
      await stakeBoth(f, id);
      await close(f, id, closeTime);
      await f.manager.connect(f.owner).resolveMarket(id, 1, ev("wrong"));
      await f.manager.connect(f.v2).resolveMarket(id, 1, ev("wrong"));
      await f.manager.connect(f.bob).disputeResolution(id, ev("challenge"));
      await f.manager.connect(f.v2).resolveDispute(id, 2, ev("right"));
      expect((await f.manager.getMarket(id)).status).to.equal(6); // one dispute vote is not enough
      await f.manager.connect(f.v3).resolveDispute(id, 2, ev("right"));
      const m = await f.manager.getMarket(id);
      expect(m.status).to.equal(2);
      expect(m.outcome).to.equal(2);
      expect(await f.manager.getDecidingValidators(id)).to.deep.equal([f.v2.address, f.v3.address]);
      expect(await f.manager.hasVotedOnDispute(id, f.v2.address)).to.equal(true);
      await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
      await f.manager.finalizeMarket(id);
      await f.manager.connect(f.bob).claim(id);
      expect(await f.manager.withdrawable(f.v2.address, f.token)).to.equal(150_000n);
      expect(await f.manager.withdrawable(f.v3.address, f.token)).to.equal(150_000n);
      expect(await f.manager.withdrawable(f.owner.address, f.token)).to.equal(0n);
    });
  });

  describe("validator replacement", function () {
    it("applies only after 48 hours, and can be cancelled", async function () {
      const f = await deployFixture();
      await expect(f.manager.connect(f.alice).announceValidatorReplacement(2, f.newValidator.address)).to.be.reverted;
      await expect(f.manager.announceValidatorReplacement(2, f.v2.address)).to.be.revertedWithCustomError(f.manager, "DuplicateValidator");
      await f.manager.announceValidatorReplacement(2, f.newValidator.address);
      await expect(f.manager.applyValidatorReplacement(2)).to.be.revertedWithCustomError(f.manager, "ReplacementNotReady");
      await f.manager.cancelValidatorReplacement(2);
      await time.increase(48 * 3600);
      await expect(f.manager.applyValidatorReplacement(2)).to.be.revertedWithCustomError(f.manager, "NoPendingReplacement");

      await f.manager.announceValidatorReplacement(2, f.newValidator.address);
      await time.increase(48 * 3600);
      await expect(f.manager.connect(f.alice).applyValidatorReplacement(2))
        .to.emit(f.manager, "ValidatorReplaced").withArgs(2, f.v3.address, f.newValidator.address);
      expect(await f.manager.validators(2)).to.equal(f.newValidator.address);
      expect(await f.manager.isValidator(f.v3.address)).to.equal(false);
      expect(await f.manager.isValidator(f.newValidator.address)).to.equal(true);
      expect(await f.manager.validatorSeat(f.newValidator.address)).to.equal(3);
    });

    it("never gives one seat a second vote, and blocks votes on markets the validator staked in", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await manual(f);
      await stakeBoth(f, id);
      await f.manager.connect(f.newValidator).stake(id, true, 5n * ONE); // staked before joining
      await close(f, id, closeTime);
      await f.manager.connect(f.v3).resolveMarket(id, 1, ev("a"));

      await f.manager.announceValidatorReplacement(2, f.newValidator.address);
      await time.increase(48 * 3600);
      await f.manager.applyValidatorReplacement(2);

      // Seat 3 already voted, and the replacement holds a position: both block a vote.
      await expect(f.manager.connect(f.newValidator).resolveMarket(id, 1, ev("a")))
        .to.be.revertedWithCustomError(f.manager, "ValidatorHasPosition");
      await expect(f.manager.connect(f.v3).resolveMarket(id, 1, ev("a")))
        .to.be.revertedWithCustomError(f.manager, "UnauthorizedValidator");
      expect((await f.manager.getMarket(id)).status).to.equal(1); // still 1 of 2 votes
      await expect(f.manager.connect(f.newValidator).stake(id, true, 5n * ONE)).to.be.reverted;
    });

    it("blocks a replacement's second vote for a seat even without a position", async function () {
      const f = await deployFixture();
      const { id, closeTime } = await manual(f);
      await stakeBoth(f, id);
      await close(f, id, closeTime);
      await f.manager.connect(f.v3).resolveMarket(id, 1, ev("a"));
      await f.manager.announceValidatorReplacement(2, f.carol.address);
      await time.increase(48 * 3600);
      await f.manager.applyValidatorReplacement(2);
      await expect(f.manager.connect(f.carol).resolveMarket(id, 1, ev("a")))
        .to.be.revertedWithCustomError(f.manager, "DuplicateVote");
    });
  });

  it("pauses new markets and stakes only; claims and refunds keep working", async function () {
    const f = await deployFixture();
    const { id, closeTime } = await manual(f);
    await stakeBoth(f, id);
    await expect(f.manager.connect(f.alice).setPaused(true)).to.be.reverted;
    await expect(f.manager.setPaused(true)).to.emit(f.manager, "PausedSet").withArgs(true);
    await expect(f.manager.connect(f.alice).stake(id, true, 5n * ONE)).to.be.revertedWithCustomError(f.manager, "Paused");
    await expect(manual(f)).to.be.revertedWithCustomError(f.manager, "Paused");

    await close(f, id, closeTime);
    await f.manager.connect(f.owner).resolveMarket(id, 1, ev("a"));
    await f.manager.connect(f.v2).resolveMarket(id, 1, ev("a"));
    const m = await f.manager.getMarket(id);
    await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
    await f.manager.finalizeMarket(id);
    await f.manager.connect(f.alice).claim(id);

    await f.manager.setPaused(false);
    await manual(f);
  });

  it("closes and finalises markets in batches, skipping ones that are not ready", async function () {
    const f = await deployFixture();
    const a = await manual(f);
    const b = await manual(f);
    await stakeBoth(f, a.id);
    await stakeBoth(f, b.id);
    await time.increaseTo(b.closeTime);
    const c = await manual(f); // still open
    await expect(f.manager.closeMarkets([a.id, b.id, c.id]))
      .to.emit(f.manager, "BatchItemSkipped").withArgs(c.id);
    expect((await f.manager.getMarket(a.id)).status).to.equal(1);
    expect((await f.manager.getMarket(b.id)).status).to.equal(1);
    expect((await f.manager.getMarket(c.id)).status).to.equal(0);

    for (const id of [a.id, b.id]) {
      await f.manager.connect(f.owner).resolveMarket(id, 1, ev("a"));
      await f.manager.connect(f.v2).resolveMarket(id, 1, ev("a"));
    }
    const m = await f.manager.getMarket(b.id);
    await time.increaseTo(Number(m.resolvedAt + m.challengePeriod));
    await f.manager.finalizeMarkets([a.id, b.id, c.id]);
    expect((await f.manager.getMarket(a.id)).status).to.equal(3);
    expect((await f.manager.getMarket(b.id)).status).to.equal(3);
    await expect(f.manager.closeMarkets([])).to.be.revertedWithCustomError(f.manager, "InvalidMarketParameters");
  });

  it("uses two-step ownership: roles move only when the new owner accepts", async function () {
    const f = await deployFixture();
    const admin = await f.manager.DEFAULT_ADMIN_ROLE();
    await f.manager.transferOwnership(f.carol.address);
    expect(await f.manager.owner()).to.equal(f.owner.address);
    expect(await f.manager.hasRole(admin, f.carol.address)).to.equal(false);
    await expect(f.manager.connect(f.alice).acceptOwnership()).to.be.reverted;
    await f.manager.connect(f.carol).acceptOwnership();
    expect(await f.manager.owner()).to.equal(f.carol.address);
    expect(await f.manager.hasRole(admin, f.carol.address)).to.equal(true);
    expect(await f.manager.hasRole(admin, f.owner.address)).to.equal(false);
  });
});
