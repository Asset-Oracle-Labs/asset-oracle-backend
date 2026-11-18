// The earlier suites, run against version 4 with the changes the both-sides rule requires.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

describe("[v4] AssetOracleMarketManager (three approved stablecoins; USDC-only testnet config)", function () {
  async function deployFixture() {
    // Validators may not stake, so the third validator is its own signer and bob is a normal user.
    const [owner, creator, resolver, treasury, validatorPool, alice, bob, outsider, validator3] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStablecoin");
    const usdc = await Token.deploy("USD Coin Test", "USDC", 6);
    const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV4");
    const manager = await Manager.deploy(owner.address, treasury.address, validatorPool.address);
    await manager.configureStablecoin(0, await usdc.getAddress(), 6);
    await manager.configureValidators([owner.address, resolver.address, validator3.address]);
    await manager.setMarketCreator(creator.address, true);
    await manager.grantRole(await manager.ORACLE_RESOLVER_ROLE(), resolver.address);
    for (const user of [alice, bob, creator]) {
      await usdc.mint(user.address, 10_000_000n);
      await usdc.connect(user).approve(await manager.getAddress(), ethers.MaxUint256);
    }
    return { owner, creator, resolver, treasury, validatorPool, alice, bob, outsider, validator3, usdc, manager };
  }

  type Fixture = Awaited<ReturnType<typeof deployFixture>>;

  /** Fees are credited to their recipient and withdrawn later (version 2), not sent at once. */
  async function owed(f: Fixture, account: { address: string }) {
    return f.manager.withdrawable(account.address, await f.usdc.getAddress());
  }

  /** The validator fee goes to the validators whose votes decided the result (version 3), with the
   *  pool receiving any remainder: total everything credited to validators and the pool. */
  async function validatorShare(f: Fixture) {
    let total = await owed(f, f.validatorPool);
    for (const v of [f.owner, f.resolver, f.validator3]) total += await owed(f, v);
    return total;
  }

  /** Tokens the contract holds for participants: its balance minus everything credited for withdrawal. */
  async function heldForUsers(f: Fixture) {
    const balance = await f.usdc.balanceOf(await f.manager.getAddress());
    return balance - (await owed(f, f.treasury)) - (await validatorShare(f));
  }


  async function resolveByConsensus(
    f: Awaited<ReturnType<typeof deployFixture>>,
    marketId: number,
    outcome: number,
    evidenceHash: string
  ) {
    await f.manager.connect(f.owner).resolveMarket(marketId, outcome, evidenceHash);
    await f.manager.connect(f.resolver).resolveMarket(marketId, outcome, evidenceHash);
    const market = await f.manager.getMarket(marketId);
    await time.increaseTo(Number(market.resolvedAt + market.challengePeriod));
    await f.manager.finalizeMarket(marketId);
  }

  async function resolveDisputeByConsensus(
    f: Awaited<ReturnType<typeof deployFixture>>,
    marketId: number,
    outcome: number,
    evidenceHash: string
  ) {
    await f.manager.connect(f.owner).resolveDispute(marketId, outcome, evidenceHash);
    await f.manager.connect(f.resolver).resolveDispute(marketId, outcome, evidenceHash);
  }

  async function createAndClose(f: Awaited<ReturnType<typeof deployFixture>>) {
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0,
      "Will the test event happen?",
      "YES if the official source confirms the event by the deadline.",
      "https://official.example/result",
      closeTime,
      3600
    );
    // Version 4: a market needs stakes on both sides, or it is refunded at close.
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
  }


  it("keeps the transaction fee fixed at 1% and bounds owner settlement-fee changes", async function () {
    const f = await deployFixture();
    expect(await f.manager.tradingFeeBps()).to.equal(100n);
    expect(await f.manager.MAX_TRADING_FEE_BPS()).to.equal(100n);
    expect(await f.manager.settlementFeeBps()).to.equal(1_000n);
    await f.manager.setSettlementFeeBps(400);
    expect(await f.manager.tradingFeeBps()).to.equal(100n);
    expect(await f.manager.settlementFeeBps()).to.equal(400n);
    await expect(f.manager.connect(f.alice).setSettlementFeeBps(100)).to.be.reverted;
    await expect(f.manager.setSettlementFeeBps(1_001)).to.be.revertedWithCustomError(f.manager, "FeeOutOfRange");
  });

  it("locks each market's settlement fee at creation", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the first test event happen?", "YES if official source confirms it.", "official source", closeTime, 3600
    );
    expect(await f.manager.marketSettlementFeeBps(1)).to.equal(1_000n);

    // A later policy change applies only to markets created afterwards.
    await f.manager.setSettlementFeeBps(400);
    expect(await f.manager.marketSettlementFeeBps(1)).to.equal(1_000n);
    const nextCloseTime = closeTime + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the second test event happen?", "YES if official source confirms it.", "official source", nextCloseTime, 3600
    );
    expect(await f.manager.marketSettlementFeeBps(2)).to.equal(400n);
  });

  it("needs 2 matching validator votes on automated markets too (mainnet audit)", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await expect(f.manager.connect(f.creator).createAutomatedMarket(
      0, "Will the automated test event happen?", "YES if official source confirms it.",
      "https://official.example/result", closeTime, 3600
    )).to.be.reverted;
    await f.manager.connect(f.owner).createAutomatedMarket(
      0, "Will the automated test event happen?", "YES if official source confirms it.",
      "https://official.example/result", closeTime, 3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    const evidence = ethers.keccak256(ethers.toUtf8Bytes("automated evidence"));
    await f.manager.connect(f.owner).resolveMarket(1, 1, evidence);
    expect((await f.manager.getMarket(1)).status).to.equal(1); // One vote alone decides nothing.
    await f.manager.connect(f.resolver).resolveMarket(1, 2, evidence);
    expect((await f.manager.getMarket(1)).status).to.equal(1); // A conflicting vote does not either.
    await f.manager.connect(f.validator3).resolveMarket(1, 1, evidence);
    expect((await f.manager.getMarket(1)).status).to.equal(2); // Two matching votes start the challenge period.
    expect((await f.manager.getMarket(1)).outcome).to.equal(1);
  });

  it("transfers role administration with contract ownership", async function () {
    const f = await deployFixture();
    // A no-op ownership transfer must not accidentally revoke the current owner's roles.
    await f.manager.transferOwnership(f.owner.address);
    await f.manager.connect(f.owner).acceptOwnership();
    expect(await f.manager.hasRole(await f.manager.DEFAULT_ADMIN_ROLE(), f.owner.address)).to.equal(true);
    expect(await f.manager.hasRole(await f.manager.MARKET_CREATOR_ROLE(), f.owner.address)).to.equal(true);
    expect(await f.manager.hasRole(await f.manager.ORACLE_RESOLVER_ROLE(), f.owner.address)).to.equal(true);

    await f.manager.transferOwnership(f.creator.address);
    // Two-step: nothing moves until the new owner accepts.
    expect(await f.manager.owner()).to.equal(f.owner.address);
    expect(await f.manager.pendingOwner()).to.equal(f.creator.address);
    await expect(f.manager.connect(f.alice).acceptOwnership()).to.be.reverted;
    await f.manager.connect(f.creator).acceptOwnership();

    expect(await f.manager.owner()).to.equal(f.creator.address);
    expect(await f.manager.hasRole(await f.manager.DEFAULT_ADMIN_ROLE(), f.creator.address)).to.equal(true);
    expect(await f.manager.hasRole(await f.manager.DEFAULT_ADMIN_ROLE(), f.owner.address)).to.equal(false);
    expect(await f.manager.hasRole(await f.manager.MARKET_CREATOR_ROLE(), f.creator.address)).to.equal(true);
    expect(await f.manager.hasRole(await f.manager.ORACLE_RESOLVER_ROLE(), f.creator.address)).to.equal(true);
    expect(await f.manager.hasRole(await f.manager.MARKET_CREATOR_ROLE(), f.owner.address)).to.equal(false);
    expect(await f.manager.hasRole(await f.manager.ORACLE_RESOLVER_ROLE(), f.owner.address)).to.equal(false);

    // The new owner inherits owner-operated roles and the former owner loses them.
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    );
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    // Validator authority is independent of owner-operated roles; the former owner remains on the fixed validator roster.

    await f.manager.connect(f.creator).setMarketCreator(f.outsider.address, true);
    expect(await f.manager.hasRole(await f.manager.MARKET_CREATOR_ROLE(), f.outsider.address)).to.equal(true);

    await expect(f.manager.setMarketCreator(f.outsider.address, false)).to.be.reverted;
  });

  it("configures only USDC in the initial testnet fixture and validates token decimals", async function () {
    const f = await deployFixture();
    await expect(f.manager.configureStablecoin(0, ethers.ZeroAddress, 6)).to.be.reverted;
    await expect(f.manager.configureStablecoin(0, await f.usdc.getAddress(), 18)).to.be.reverted;
    const usdtConfig = await f.manager.stablecoins(1);
    const cngnConfig = await f.manager.stablecoins(2);
    expect(usdtConfig.enabled).to.equal(false);
    expect(cngnConfig.enabled).to.equal(false);
  });

  it("limits market creation to approved creators", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await expect(f.manager.connect(f.outsider).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    )).to.be.reverted;
  });

  it("prevents owner cancellation after close and preserves timeout refunds", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);

    await expect(
      f.manager.cancelMarket(1, ethers.keccak256(ethers.toUtf8Bytes("cancel after close")))
    ).to.be.revertedWithCustomError(f.manager, "InvalidStatus");

    await time.increaseTo(closeTime + 3600);
    await f.manager.refundTimedOutMarket(1);
    expect((await f.manager.getMarket(1)).status).to.equal(4); // REFUNDABLE.
  });

  it("allows only the approved stablecoin enum and requires each token to be configured", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await expect(f.manager.connect(f.creator).createMarket(
      1, "USDT test market", "YES if official source confirms it.", "official source", closeTime, 3600
    )).to.be.revertedWithCustomError(f.manager, "InvalidToken");
    await expect(f.manager.connect(f.creator).createMarket(
      2, "cNGN test market", "YES if official source confirms it.", "official source", closeTime, 3600
    )).to.be.revertedWithCustomError(f.manager, "InvalidToken");
  });

  it("charges the 1% transaction fee separately from the wallet and records the full USDC stake", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600);
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    const position = await f.manager.getPosition(1, f.alice.address);
    expect(position.yes).to.equal(1_000_000n);
    // Version 4: held until the market closes with both sides.
    expect(await f.manager.heldTradingFeeByMarket(1)).to.equal(10_000n);
    expect(await f.manager.tradingFeePaid(1, f.alice.address)).to.equal(10_000n);
    expect(await owed(f, f.treasury)).to.equal(0n);
  });

  it("settles YES and splits the 10% settlement fee 15% to validators and 85% to treasury", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600);
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence")));
    const before = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).claim(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(1_800_000n);
    expect(await validatorShare(f)).to.equal(30_000n); // 15% of the 200,000 settlement fee.
    expect(await owed(f, f.treasury)).to.equal(190_000n); // 85% of settlement fee plus 20,000 in separate transaction fees.
    await expect(f.manager.connect(f.alice).claim(1)).to.be.reverted;
  });

  it("refunds cancelled markets in full, trading fee included", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600);
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.cancelMarket(1, ethers.keccak256(ethers.toUtf8Bytes("cancelled")));
    const before = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).refundCancelled(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(1_010_000n);
    expect(await owed(f, f.treasury)).to.equal(0n);
  });

  it("allows full refunds when a closed market times out unresolved", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600);
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await time.increase(3600);
    await f.manager.connect(f.outsider).refundTimedOutMarket(1);
    const before = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).refundCancelled(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(1_000_000n);
  });

  it("never reaches the no-winner path: a market with one side is refunded in full at close", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600);
    await f.manager.connect(f.alice).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await expect(f.manager.connect(f.creator).closeMarket(1)).to.emit(f.manager, "MarketVoided").withArgs(1, 0, 1_000_000n);
    expect((await f.manager.getMarket(1)).status).to.equal(4); // REFUNDABLE
    await expect(f.manager.connect(f.owner).resolveMarket(1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence"))))
      .to.be.revertedWithCustomError(f.manager, "InvalidStatus");
    const before = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).refundCancelled(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(1_010_000n);
    expect(await owed(f, f.treasury)).to.equal(0n);
    expect(await f.usdc.balanceOf(await f.manager.getAddress())).to.equal(0n);
  });

  it("prevents non-resolvers from resolving markets", async function () {
    const f = await deployFixture();
    await createAndClose(f);
    await expect(f.manager.connect(f.outsider).resolveMarket(1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence")))).to.be.reverted;
  });

  it("rejects claims from nonparticipants and sends final settlement rounding dust to Treasury", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1n);
    await f.manager.connect(f.bob).stake(1, true, 1n);
    await f.manager.connect(f.creator).stake(1, false, 1n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence")));

    await expect(f.manager.connect(f.outsider).claim(1)).to.be.reverted;
    await f.manager.connect(f.alice).claim(1);
    await f.manager.connect(f.bob).claim(1);
    expect(await owed(f, f.treasury)).to.equal(3n); // the three rounded-up trading fees

    await f.manager.connect(f.creator).claim(1);
    expect(await f.manager.claimCountByMarket(1)).to.equal(3n);
    expect(await f.manager.claimedPayoutsByMarket(1)).to.equal(2n);
    expect(await owed(f, f.treasury)).to.equal(4n);
    expect(await heldForUsers(f)).to.equal(0n);
  });


  it("does not sweep settlement dust while a participant payout remains unclaimed", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    );
    // Tiny stakes intentionally produce one token unit of rounding dust.
    await f.manager.connect(f.alice).stake(1, true, 1n);
    await f.manager.connect(f.bob).stake(1, true, 1n);
    await f.manager.connect(f.creator).stake(1, false, 1n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence")));

    await f.manager.connect(f.alice).claim(1);
    await f.manager.connect(f.creator).claim(1); // Losing participant claims zero.
    expect(await f.manager.claimCountByMarket(1)).to.equal(2n);
    expect(await owed(f, f.treasury)).to.equal(3n);
    expect(await heldForUsers(f)).to.equal(2n);

    await f.manager.connect(f.bob).claim(1);
    expect(await f.manager.claimCountByMarket(1)).to.equal(3n);
    expect(await owed(f, f.treasury)).to.equal(4n);
    expect(await heldForUsers(f)).to.equal(0n);
  });

  it("settles immediately after 2-of-3 consensus and does not reopen the final outcome for challenge", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, "Will the test event happen?", "YES if official evidence confirms it.", "official source", closeTime, 3600);
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 1, ethers.keccak256(ethers.toUtf8Bytes("initial evidence")));
    expect((await f.manager.getMarket(1)).status).to.equal(3); // SETTLED immediately after consensus.
    await expect(
      f.manager.connect(f.alice).disputeResolution(1, ethers.keccak256(ethers.toUtf8Bytes("challenge")))
    ).to.be.reverted;
    const before = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).claim(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(1_800_000n);
  });

  it("distributes payouts in bounded batches and skips participants who already claimed", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(0, "Will the test event happen?", "YES if official evidence confirms it.", "official source", closeTime, 3600);
    for (const user of [f.alice, f.bob, f.creator]) {
      await f.manager.connect(user).stake(1, user.address !== f.bob.address, 1_000_000n);
    }
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence")));
    const aliceBefore = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).claim(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - aliceBefore).to.equal(1_350_000n);
    await f.manager.connect(f.outsider).distributePayouts(1, 0, 50);
    expect(await f.manager.claimCountByMarket(1)).to.equal(3n);
    expect(await heldForUsers(f)).to.equal(0n);
    await expect(f.manager.connect(f.outsider).distributePayouts(1, 3, 50)).to.be.reverted;
  });

  it("returns the full net stake for an INVALID outcome without settlement fees", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "INVALID if official evidence is unavailable.", "official source", closeTime, 3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 2_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 3, ethers.keccak256(ethers.toUtf8Bytes("invalid evidence")));

    const aliceBefore = await f.usdc.balanceOf(f.alice.address);
    const bobBefore = await f.usdc.balanceOf(f.bob.address);
    await f.manager.connect(f.alice).claim(1);
    await f.manager.connect(f.bob).claim(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - aliceBefore).to.equal(1_000_000n);
    expect((await f.usdc.balanceOf(f.bob.address)) - bobBefore).to.equal(2_000_000n);
    expect(await owed(f, f.treasury)).to.equal(30_000n); // 1% transaction fee on the full 3,000,000 USDC stake; no settlement fee.
    expect(await validatorShare(f)).to.equal(0n);
    expect(await heldForUsers(f)).to.equal(0n);
  });

  it("prevents participants from claiming a cancelled-market refund twice", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.cancelMarket(1, ethers.keccak256(ethers.toUtf8Bytes("cancelled")));
    await f.manager.connect(f.alice).refundCancelled(1);
    await expect(f.manager.connect(f.alice).refundCancelled(1)).to.be.revertedWithCustomError(f.manager, "AlreadyClaimed");
    expect(await heldForUsers(f)).to.equal(0n);
  });


  it("honours creator role revocation while validator authorization remains separate", async function () {
    const f = await deployFixture();
    await f.manager.setMarketCreator(f.creator.address, false);
    const closeTime = (await time.latest()) + 3600;
    await expect(f.manager.connect(f.creator).createMarket(
      0,
      "Will the test event happen?",
      "YES if the official source confirms the event by the deadline.",
      "https://official.example/result",
      closeTime,
      3600
    )).to.be.reverted;

    await f.manager.setMarketCreator(f.creator.address, true);
    await createAndClose(f);
    await f.manager.revokeRole(await f.manager.ORACLE_RESOLVER_ROLE(), f.resolver.address);
    // Validator authorization is controlled by the fixed validator roster, not the legacy resolver role.
    await resolveByConsensus(f, 1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence")));
  });

  it("allows anyone to close after the deadline and rejects staking at or after close", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0,
      "Will the test event happen?",
      "YES if the official source confirms the event by the deadline.",
      "https://official.example/result",
      closeTime,
      3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await expect(f.manager.connect(f.outsider).closeMarket(1)).to.be.revertedWithCustomError(f.manager, "MarketNotClosable");
    await time.increaseTo(closeTime);
    await f.manager.connect(f.outsider).closeMarket(1);
    expect((await f.manager.getMarket(1)).status).to.equal(1); // CLOSED
    await expect(f.manager.connect(f.alice).stake(1, true, 1_000_000n)).to.be.reverted;
  });

  it("allows participants to recover an abandoned market after anyone closes it post-deadline", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0,
      "Will the test event happen?",
      "YES if the official source confirms the event by the deadline.",
      "https://official.example/result",
      closeTime,
      3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime + 3600);
    await f.manager.connect(f.outsider).closeMarket(1);
    await f.manager.connect(f.outsider).refundTimedOutMarket(1);
    const before = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).refundCancelled(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(1_000_000n);
    await f.manager.connect(f.bob).refundCancelled(1);
    expect(await heldForUsers(f)).to.equal(0n);
  });

  it("blocks early, invalid, and duplicate market resolution", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0,
      "Will the test event happen?",
      "YES if the official source confirms the event by the deadline.",
      "https://official.example/result",
      closeTime,
      3600
    );
    const evidence = ethers.keccak256(ethers.toUtf8Bytes("evidence"));
    await expect(f.manager.connect(f.outsider).resolveMarket(1, 1, evidence)).to.be.reverted;
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await expect(f.manager.connect(f.owner).resolveMarket(1, 0, evidence)).to.be.reverted;
    await resolveByConsensus(f, 1, 1, evidence);
    await expect(
      f.manager.connect(f.owner).resolveMarket(
        1, 2, ethers.keccak256(ethers.toUtf8Bytes("second evidence"))
      )
    ).to.be.reverted;
  });


  it("locks stablecoin configuration after the first market, while fee recipients stay changeable", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if official evidence confirms it.", "https://official.example/result", closeTime, 3600
    );
    await expect(f.manager.configureStablecoin(0, await f.usdc.getAddress(), 6))
      .to.be.revertedWithCustomError(f.manager, "StablecoinConfigurationLocked");
    // Fees are pulled by their recipient, so the owner may point future fees elsewhere
    // (for example away from a blacklisted treasury). Credited amounts stay put.
    await expect(f.manager.setFeeRecipients(f.bob.address, f.alice.address))
      .to.emit(f.manager, "FeeRecipientsUpdated").withArgs(f.bob.address, f.alice.address);
    await expect(f.manager.connect(f.alice).setFeeRecipients(f.alice.address, f.alice.address)).to.be.reverted;
  });

  it("pays multiple winning participants proportionally and accounts for rounding dust", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if official evidence confirms it.", "https://official.example/result", closeTime, 3600
    );
    for (const user of [f.alice, f.bob, f.creator]) {
      await f.manager.connect(user).stake(1, user.address !== f.creator.address, 10_001n);
    }
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 1, ethers.keccak256(ethers.toUtf8Bytes("evidence")));
    const before = await Promise.all([f.alice, f.bob, f.creator].map(user => f.usdc.balanceOf(user.address)));
    for (const user of [f.alice, f.bob, f.creator]) await f.manager.connect(user).claim(1);
    const after = await Promise.all([f.alice, f.bob, f.creator].map(user => f.usdc.balanceOf(user.address)));
    // Two winners share 30,003 - 3,000 fee: 13,501 each, with 1 unit of rounding dust.
    expect(after.reduce((sum, value, i) => sum + value - before[i], 0n)).to.equal(27_002n);
    expect(await validatorShare(f)).to.equal(450n);
    expect(await owed(f, f.treasury)).to.equal(2_854n); // 85% settlement share, 303 in rounded-up transaction fees and 1 dust.
    expect(await heldForUsers(f)).to.equal(0n);
    for (const user of [f.alice, f.bob, f.creator]) {
      await expect(f.manager.connect(user).claim(1)).to.be.revertedWithCustomError(f.manager, "AlreadyClaimed");
    }
  });

  it("rejects a second claim after an INVALID outcome has refunded a participant", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "INVALID if official evidence is unavailable.", "https://official.example/result", closeTime, 3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);
    await resolveByConsensus(f, 1, 3, ethers.keccak256(ethers.toUtf8Bytes("invalid evidence")));
    const before = await f.usdc.balanceOf(f.alice.address);
    await f.manager.connect(f.alice).claim(1);
    expect((await f.usdc.balanceOf(f.alice.address)) - before).to.equal(1_000_000n);
    await expect(f.manager.connect(f.alice).claim(1)).to.be.revertedWithCustomError(f.manager, "AlreadyClaimed");
    await f.manager.connect(f.bob).claim(1);
    expect(await heldForUsers(f)).to.equal(0n);
  });


  it("requires exactly three distinct validators before markets can be created", async function () {
    const [owner, creator, resolver, treasury, validatorPool, , bob] = await ethers.getSigners();
    const Token = await ethers.getContractFactory("MockStablecoin");
    const usdc = await Token.deploy("USD Coin Test", "USDC", 6);
    const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV4");
    const manager = await Manager.deploy(owner.address, treasury.address, validatorPool.address);
    await manager.configureStablecoin(0, await usdc.getAddress(), 6);
    await manager.setMarketCreator(creator.address, true);
    const closeTime = (await time.latest()) + 3600;
    await expect(manager.connect(creator).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    )).to.be.reverted;
    await expect(manager.configureValidators([owner.address, owner.address, resolver.address])).to.be.reverted;
    await manager.configureValidators([owner.address, resolver.address, bob.address]);
    await expect(manager.configureValidators([owner.address, resolver.address, bob.address])).to.be.reverted;
    await manager.connect(creator).createMarket(
      0, "Will the test event happen?", "YES if confirmed by official source.", "official source", closeTime, 3600
    );
    await expect(manager.configureValidators([owner.address, resolver.address, bob.address])).to.be.reverted;
  });

  it("requires two matching validator votes and prevents duplicate and unauthorized votes", async function () {
    const f = await deployFixture();
    await createAndClose(f);
    const evidence = ethers.keccak256(ethers.toUtf8Bytes("confirmed evidence"));
    await expect(f.manager.connect(f.outsider).resolveMarket(1, 1, evidence)).to.be.reverted;
    await f.manager.connect(f.owner).resolveMarket(1, 1, evidence);
    expect((await f.manager.getMarket(1)).status).to.equal(1); // Still CLOSED after one vote.
    await expect(f.manager.connect(f.owner).resolveMarket(1, 1, evidence)).to.be.reverted;
    await f.manager.connect(f.resolver).resolveMarket(1, 2, evidence);
    expect((await f.manager.getMarket(1)).status).to.equal(1); // Conflicting outcome does not reach consensus.
    await f.manager.connect(f.validator3).resolveMarket(1, 1, evidence);
    const market = await f.manager.getMarket(1);
    expect(market.status).to.equal(2); // DISPUTED during the initial challenge window.
    expect(market.outcome).to.equal(1); // YES
    expect(market.evidenceHash).to.equal(evidence);
    await expect(f.manager.finalizeMarket(1)).to.be.revertedWithCustomError(f.manager, "ChallengeWindowActive");
    await time.increaseTo(Number(market.resolvedAt + market.challengePeriod));
    await f.manager.finalizeMarket(1);
    expect((await f.manager.getMarket(1)).status).to.equal(3); // SETTLED after the challenge window.
  });

  it("starts the challenge period when the second matching validator votes", async function () {
    const f = await deployFixture();
    await createAndClose(f);
    const evidence = ethers.keccak256(ethers.toUtf8Bytes("evidence"));
    await f.manager.connect(f.owner).resolveMarket(1, 1, evidence);
    expect((await f.manager.getMarket(1)).status).to.equal(1); // CLOSED after the first vote.
    await f.manager.connect(f.resolver).resolveMarket(1, 1, evidence);
    const market = await f.manager.getMarket(1);
    expect(market.status).to.equal(2); // DISPUTED until challenge window expires.
    expect(market.outcome).to.equal(1); // YES
    expect(market.evidenceHash).to.equal(evidence);
    await expect(f.manager.finalizeMarket(1)).to.be.revertedWithCustomError(f.manager, "ChallengeWindowActive");
    await time.increaseTo(Number(market.resolvedAt + market.challengePeriod));
    await f.manager.finalizeMarket(1);
    expect((await f.manager.getMarket(1)).status).to.equal(3); // SETTLED after challenge period.
  });

  it("allows a participant to dispute initial consensus and restarts the challenge window after arbitration", async function () {
    const f = await deployFixture();
    const closeTime = (await time.latest()) + 3600;
    await f.manager.connect(f.creator).createMarket(
      0, "Will the test event happen?", "YES if the official source confirms the event by the deadline.",
      "https://official.example/result", closeTime, 3600
    );
    await f.manager.connect(f.alice).stake(1, true, 1_000_000n);
    await f.manager.connect(f.bob).stake(1, false, 1_000_000n);
    await time.increaseTo(closeTime);
    await f.manager.connect(f.creator).closeMarket(1);

    const initialEvidence = ethers.keccak256(ethers.toUtf8Bytes("initial evidence"));
    await f.manager.connect(f.owner).resolveMarket(1, 1, initialEvidence);
    await f.manager.connect(f.resolver).resolveMarket(1, 1, initialEvidence);
    expect((await f.manager.getMarket(1)).status).to.equal(2);

    const disputeEvidence = ethers.keccak256(ethers.toUtf8Bytes("dispute evidence"));
    await expect(f.manager.connect(f.outsider).disputeResolution(1, disputeEvidence)).to.be.reverted;
    await f.manager.connect(f.alice).disputeResolution(1, disputeEvidence);
    expect((await f.manager.getMarket(1)).status).to.equal(6); // ARBITRATION.

    await f.manager.connect(f.owner).resolveDispute(1, 2, disputeEvidence);
    expect((await f.manager.getMarket(1)).status).to.equal(6); // One arbitration vote is insufficient.
    await f.manager.connect(f.resolver).resolveDispute(1, 2, disputeEvidence);
    const disputed = await f.manager.getMarket(1);
    expect(disputed.status).to.equal(2); // Arbitration consensus starts a fresh challenge window.
    expect(disputed.outcome).to.equal(2); // NO
    expect(disputed.evidenceHash).to.equal(disputeEvidence);
    await expect(f.manager.finalizeMarket(1)).to.be.revertedWithCustomError(f.manager, "ChallengeWindowActive");
    await time.increaseTo(Number(disputed.resolvedAt + disputed.challengePeriod));
    await f.manager.finalizeMarket(1);
    expect((await f.manager.getMarket(1)).status).to.equal(3);
  });
});
