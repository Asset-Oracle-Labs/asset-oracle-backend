// Rewards update (21 Dec 2026): Markets V7 charges a 2% trading fee and a 5% default settlement fee, and sends 40% of
// each released trading fee to AssetOracleRewardsPot, which pays ambassadors and affiliates weekly by Merkle claim.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

const HOUR = 3600;
const DAY = 24 * HOUR;
const YES = 1;
const E1 = ethers.id("evidence-1");
const USDT = (n: number) => ethers.parseUnits(String(n), 6);
const coder = ethers.AbiCoder.defaultAbiCoder();

// Same leaf and pair hashing as OpenZeppelin's StandardMerkleTree / MerkleProof.
const leafOf = (weekId: bigint, account: string, amount: bigint) =>
  ethers.keccak256(ethers.keccak256(coder.encode(["uint256", "address", "uint256"], [weekId, account, amount])));
const hashPair = (a: string, b: string) =>
  ethers.keccak256(BigInt(a) < BigInt(b) ? ethers.concat([a, b]) : ethers.concat([b, a]));
function tree(leaves: string[]) {
  const layers: string[][] = [leaves];
  while (layers[layers.length - 1].length > 1) {
    const prev = layers[layers.length - 1];
    const next: string[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i]);
    layers.push(next);
  }
  const proof = (index: number) => {
    const out: string[] = [];
    for (let l = 0; l < layers.length - 1; l++) {
      const sibling = index ^ 1;
      if (sibling < layers[l].length) out.push(layers[l][sibling]);
      index = Math.floor(index / 2);
    }
    return out;
  };
  return { root: layers[layers.length - 1][0], proof };
}

async function fixture() {
  const [owner, treasury, pool, alice, bob, carol, creator, bot, guardian, v1, v2, v3, v4, v5, outsider] = await ethers.getSigners();
  const usdt = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", 6);
  const verify = await (await ethers.getContractFactory("AssetOracleVerifyV2")).deploy(owner.address);
  const pot = await (await ethers.getContractFactory("AssetOracleRewardsPot"))
    .deploy(owner.address, await usdt.getAddress(), treasury.address, bot.address, guardian.address);
  const manager = await (await ethers.getContractFactory("AssetOracleMarketManagerV7"))
    .deploy(owner.address, treasury.address, pool.address, await verify.getAddress(), await pot.getAddress());
  await manager.configureStablecoin(1, await usdt.getAddress(), 6);
  const validators = [v1, v2, v3, v4, v5];
  await verify.configureValidators(validators.map((v) => v.address) as never);
  await verify.setRequester(await manager.getAddress(), true);
  for (const user of [alice, bob, carol]) {
    await usdt.mint(user.address, USDT(100_000));
    await usdt.connect(user).approve(await manager.getAddress(), ethers.MaxUint256);
  }
  const closeTime = (await time.latest()) + 2 * DAY;
  await manager.createAutomatedMarket(1, "Will the test event happen?", "YES if the official source confirms it.",
    "https://official.example/result", closeTime, HOUR);
  const id = Number(await manager.marketCount());
  return { owner, treasury, alice, bob, carol, creator, bot, guardian, outsider, validators, usdt, verify, pot, manager, id, closeTime };
}

type F = Awaited<ReturnType<typeof fixture>>;
const token = async (f: F) => f.usdt.getAddress();
const potAddress = async (f: F) => f.pot.getAddress();

describe("Rewards update: fees and the rewards pot", function () {
  describe("Markets V7 fees", function () {
    it("charges a 2% trading fee and a 5% default settlement fee", async function () {
      const f = await fixture();
      expect(await f.manager.tradingFeeBps()).to.equal(200n);
      expect(await f.manager.settlementFeeBps()).to.equal(500n);
      expect(await f.manager.marketSettlementFeeBps(f.id)).to.equal(500n);
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.manager.connect(f.alice).stake(f.id, true, USDT(100));
      expect(before - (await f.usdt.balanceOf(f.alice.address))).to.equal(USDT(102));
    });

    it("the settlement fee can still be changed only up to the 10% cap", async function () {
      const f = await fixture();
      await f.manager.setSettlementFeeBps(1_000);
      await expect(f.manager.setSettlementFeeBps(1_001)).to.be.revertedWithCustomError(f.manager, "FeeOutOfRange");
    });

    it("refuses a rewards pot that is not a contract", async function () {
      const f = await fixture();
      const Manager = await ethers.getContractFactory("AssetOracleMarketManagerV7");
      await expect(Manager.deploy(f.owner.address, f.treasury.address, f.owner.address, await f.verify.getAddress(), f.alice.address))
        .to.be.revertedWithCustomError(Manager, "InvalidAddress");
    });

    it("splits a released trading fee: 20% creator, 40% rewards pot, 40% treasury", async function () {
      const f = await fixture();
      await f.manager.setFeeCreator(f.id, f.creator.address);
      await f.manager.connect(f.alice).stake(f.id, true, USDT(300));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(200)); // 10 USDT of trading fees in all
      await time.increaseTo(f.closeTime);
      await f.manager.closeMarket(f.id);
      expect(await f.manager.withdrawable(f.creator.address, await token(f))).to.equal(USDT(2));
      expect(await f.manager.withdrawable(await potAddress(f), await token(f))).to.equal(USDT(4));
      expect(await f.manager.withdrawable(f.treasury.address, await token(f))).to.equal(USDT(4));
      // Anyone can move the pot's credit into the pot; it can only go there.
      await f.manager.connect(f.outsider).withdrawFor(await potAddress(f), await token(f));
      expect(await f.usdt.balanceOf(await potAddress(f))).to.equal(USDT(4));
      expect(await f.pot.unallocated()).to.equal(USDT(4));
    });

    it("without a creator, 40% goes to the pot and 60% to the treasury", async function () {
      const f = await fixture();
      await f.manager.connect(f.alice).stake(f.id, true, USDT(300));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(200));
      await time.increaseTo(f.closeTime);
      await f.manager.closeMarket(f.id);
      expect(await f.manager.withdrawable(await potAddress(f), await token(f))).to.equal(USDT(4));
      expect(await f.manager.withdrawable(f.treasury.address, await token(f))).to.equal(USDT(6));
    });

    it("a refunded market returns the trading fee and nothing reaches the pot", async function () {
      const f = await fixture();
      await f.manager.connect(f.alice).stake(f.id, true, USDT(100)); // one side only
      await time.increaseTo(f.closeTime);
      await f.manager.closeMarket(f.id);
      expect(await f.manager.withdrawable(await potAddress(f), await token(f))).to.equal(0n);
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.manager.distributeRefunds(f.id, 0, 10);
      expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(USDT(102));
    });

    it("the settlement fee is never shared: winners get stake + 95% of the losing side", async function () {
      const f = await fixture();
      await f.manager.connect(f.alice).stake(f.id, true, USDT(300));
      await f.manager.connect(f.bob).stake(f.id, false, USDT(200));
      await time.increaseTo(f.closeTime);
      await f.manager.closeMarket(f.id);
      const qid = Number(await f.manager.verifyQuestionId(f.id));
      for (const v of f.validators.slice(0, 3)) await f.verify.connect(v).vote(qid, YES, E1);
      await time.increase(HOUR + 1);
      await f.manager.finalizeMarket(f.id);
      const potBefore = await f.manager.withdrawable(await potAddress(f), await token(f));
      const before = await f.usdt.balanceOf(f.alice.address);
      await f.manager.connect(f.alice).claim(f.id);
      expect((await f.usdt.balanceOf(f.alice.address)) - before).to.equal(USDT(490)); // 300 + 200 - 5% of 200
      expect(await f.manager.withdrawable(await potAddress(f), await token(f))).to.equal(potBefore);
    });
  });

  describe("AssetOracleRewardsPot", function () {
    const WEEK = 1_766_358_000n; // a Monday 00:00 Lagos time, used as the week id

    async function funded(f: F, amount: bigint) {
      await f.usdt.mint(await potAddress(f), amount);
    }
    function week(f: F, weekId = WEEK) {
      const rows: [string, bigint][] = [[f.alice.address, USDT(5)], [f.bob.address, USDT(3)], [f.carol.address, USDT(2)]];
      const t = tree(rows.map(([a, n]) => leafOf(weekId, a, n)));
      return { rows, root: t.root, proof: t.proof, total: USDT(10) };
    }

    it("only the poster posts, never more than the unallocated balance", async function () {
      const f = await fixture();
      await funded(f, USDT(9));
      const w = week(f);
      await expect(f.pot.connect(f.owner).postWeek(WEEK, w.root, w.total)).to.be.revertedWithCustomError(f.pot, "NotAllowed");
      await expect(f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total)).to.be.revertedWithCustomError(f.pot, "AmountTooLarge");
      await funded(f, USDT(1));
      await expect(f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total)).to.emit(f.pot, "WeekPosted").withArgs(WEEK, w.root, w.total);
      await expect(f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total)).to.be.revertedWithCustomError(f.pot, "InvalidWeek");
      expect(await f.pot.allocated()).to.equal(w.total);
      expect(await f.pot.unallocated()).to.equal(0n);
    });

    it("a week is claimable 24 hours after posting, by each earner's own wallet, once", async function () {
      const f = await fixture();
      await funded(f, USDT(10));
      const w = week(f);
      await f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total);
      await expect(f.pot.connect(f.alice).claim(WEEK, USDT(5), w.proof(0))).to.be.revertedWithCustomError(f.pot, "NotClaimable");
      await time.increase(DAY);
      await expect(f.pot.connect(f.bob).claim(WEEK, USDT(5), w.proof(0))).to.be.revertedWithCustomError(f.pot, "InvalidProof");
      await expect(f.pot.connect(f.alice).claim(WEEK, USDT(6), w.proof(0))).to.be.revertedWithCustomError(f.pot, "InvalidProof");
      await expect(f.pot.connect(f.alice).claim(WEEK, USDT(5), w.proof(0))).to.emit(f.pot, "Claimed").withArgs(WEEK, f.alice.address, USDT(5));
      expect(await f.usdt.balanceOf(f.alice.address)).to.equal(USDT(100_005));
      await expect(f.pot.connect(f.alice).claim(WEEK, USDT(5), w.proof(0))).to.be.revertedWithCustomError(f.pot, "AlreadyClaimed");
      expect(await f.pot.allocated()).to.equal(USDT(5));
    });

    it("claims several weeks at once", async function () {
      const f = await fixture();
      await funded(f, USDT(20));
      const w1 = week(f, WEEK);
      const w2 = week(f, WEEK + 604_800n);
      await f.pot.connect(f.bot).postWeek(WEEK, w1.root, w1.total);
      await f.pot.connect(f.bot).postWeek(WEEK + 604_800n, w2.root, w2.total);
      await time.increase(DAY);
      await f.pot.connect(f.bob).claimMany([WEEK, WEEK + 604_800n], [USDT(3), USDT(3)], [w1.proof(1), w2.proof(1)]);
      expect(await f.usdt.balanceOf(f.bob.address)).to.equal(USDT(100_006));
    });

    it("freezing one wallet stops only that wallet", async function () {
      const f = await fixture();
      await funded(f, USDT(10));
      const w = week(f);
      await f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total);
      await expect(f.pot.connect(f.bot).setFrozen(f.alice.address, true, "test")).to.be.revertedWithCustomError(f.pot, "NotAllowed");
      // A freeze must say why, and the reason is logged.
      await expect(f.pot.connect(f.guardian).setFrozen(f.alice.address, true, "")).to.be.revertedWithCustomError(f.pot, "ReasonRequired");
      await expect(f.pot.connect(f.guardian).setFrozen(f.alice.address, true, "referrals under review"))
        .to.emit(f.pot, "FrozenSet").withArgs(f.alice.address, true, "referrals under review");
      await time.increase(DAY);
      await expect(f.pot.connect(f.alice).claim(WEEK, USDT(5), w.proof(0))).to.be.revertedWithCustomError(f.pot, "AccountFrozen");
      await f.pot.connect(f.bob).claim(WEEK, USDT(3), w.proof(1));
      await f.pot.connect(f.owner).setFrozen(f.alice.address, false, "");
      await f.pot.connect(f.alice).claim(WEEK, USDT(5), w.proof(0));
    });

    it("a week can be cancelled during its 24-hour wait, not after", async function () {
      const f = await fixture();
      await funded(f, USDT(20));
      const w = week(f);
      await f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total);
      await expect(f.pot.connect(f.bot).cancelWeek(WEEK)).to.be.revertedWithCustomError(f.pot, "NotAllowed");
      await f.pot.connect(f.guardian).cancelWeek(WEEK);
      expect(await f.pot.allocated()).to.equal(0n);
      await time.increase(DAY);
      await expect(f.pot.connect(f.alice).claim(WEEK, USDT(5), w.proof(0))).to.be.revertedWithCustomError(f.pot, "NotClaimable");
      const corrected = WEEK + 1n;
      const w2 = week(f, corrected);
      await f.pot.connect(f.bot).postWeek(corrected, w2.root, w2.total);
      await time.increase(DAY);
      await expect(f.pot.connect(f.owner).cancelWeek(corrected)).to.be.revertedWithCustomError(f.pot, "InvalidWeek");
      await f.pot.connect(f.alice).claim(corrected, USDT(5), w2.proof(0));
    });

    it("a bad root can never pay out more than the week's total", async function () {
      const f = await fixture();
      await funded(f, USDT(100));
      const big = tree([leafOf(WEEK, f.alice.address, USDT(50)), leafOf(WEEK, f.bob.address, USDT(1))]);
      await f.pot.connect(f.bot).postWeek(WEEK, big.root, USDT(10));
      await time.increase(DAY);
      await expect(f.pot.connect(f.alice).claim(WEEK, USDT(50), big.proof(0))).to.be.revertedWithCustomError(f.pot, "AmountTooLarge");
      await f.pot.connect(f.bob).claim(WEEK, USDT(1), big.proof(1));
    });

    it("only unallocated money returns to the treasury, and only there", async function () {
      const f = await fixture();
      await funded(f, USDT(15));
      const w = week(f);
      await f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total);
      await expect(f.pot.connect(f.outsider).returnToTreasury(USDT(1))).to.be.revertedWithCustomError(f.pot, "NotAllowed");
      await expect(f.pot.connect(f.bot).returnToTreasury(USDT(6))).to.be.revertedWithCustomError(f.pot, "AmountTooLarge");
      await f.pot.connect(f.bot).returnToTreasury(USDT(5));
      expect(await f.usdt.balanceOf(f.treasury.address)).to.equal(USDT(5));
      expect(await f.usdt.balanceOf(await potAddress(f))).to.equal(USDT(10));
    });

    it("after 180 days a week's unclaimed balance becomes unallocated again", async function () {
      const f = await fixture();
      await funded(f, USDT(10));
      const w = week(f);
      await f.pot.connect(f.bot).postWeek(WEEK, w.root, w.total);
      await time.increase(DAY);
      await f.pot.connect(f.alice).claim(WEEK, USDT(5), w.proof(0));
      await expect(f.pot.closeWeek(WEEK)).to.be.revertedWithCustomError(f.pot, "NotClaimable");
      await time.increase(180 * DAY);
      await expect(f.pot.connect(f.outsider).closeWeek(WEEK)).to.emit(f.pot, "WeekClosed").withArgs(WEEK, USDT(5));
      expect(await f.pot.unallocated()).to.equal(USDT(5));
      await expect(f.pot.connect(f.bob).claim(WEEK, USDT(3), w.proof(1))).to.be.revertedWithCustomError(f.pot, "NotClaimable");
    });

    it("final review L7: a new treasury takes effect only 48 hours after it is announced, and can be cancelled", async function () {
      const f = await fixture();
      await funded(f, USDT(10));
      await expect(f.pot.connect(f.guardian).announceTreasury(f.carol.address)).to.be.revertedWithCustomError(f.pot, "OwnableUnauthorizedAccount");
      await f.pot.announceTreasury(f.carol.address);
      await expect(f.pot.applyTreasury()).to.be.revertedWithCustomError(f.pot, "TooEarly");
      // Until then the unallocated balance can still only go to the old treasury.
      await f.pot.connect(f.bot).returnToTreasury(USDT(1));
      expect(await f.usdt.balanceOf(f.treasury.address)).to.equal(USDT(1));
      await f.pot.connect(f.guardian).cancelTreasuryChange();
      await time.increase(2 * DAY);
      await expect(f.pot.applyTreasury()).to.be.revertedWithCustomError(f.pot, "InvalidAddress");
      await f.pot.announceTreasury(f.carol.address);
      await time.increase(2 * DAY);
      await expect(f.pot.connect(f.outsider).applyTreasury()).to.emit(f.pot, "TreasurySet").withArgs(f.carol.address);
      expect(await f.pot.treasury()).to.equal(f.carol.address);
    });

    it("final review L8: another token sent to the pot goes to the treasury, never the pot's own", async function () {
      const f = await fixture();
      await funded(f, USDT(10));
      const other = await (await ethers.getContractFactory("MockStablecoin")).deploy("USD Coin", "USDC", 6);
      await other.mint(await potAddress(f), USDT(7));
      await f.pot.connect(f.outsider).sweepOtherToken(await other.getAddress());
      expect(await other.balanceOf(f.treasury.address)).to.equal(USDT(7));
      await expect(f.pot.sweepOtherToken(await f.usdt.getAddress())).to.be.revertedWithCustomError(f.pot, "NotAllowed");
      await expect(f.pot.sweepOtherToken(await other.getAddress())).to.be.revertedWithCustomError(f.pot, "AmountTooLarge");
    });

    it("settings: owner only, no zero addresses, ownership cannot be renounced", async function () {
      const f = await fixture();
      await expect(f.pot.connect(f.guardian).setPoster(f.alice.address)).to.be.revertedWithCustomError(f.pot, "OwnableUnauthorizedAccount");
      await expect(f.pot.setPoster(ethers.ZeroAddress)).to.be.revertedWithCustomError(f.pot, "InvalidAddress");
      await f.pot.setPoster(f.alice.address);
      await f.pot.setGuardian(f.bob.address);
      expect(await f.pot.poster()).to.equal(f.alice.address);
      await expect(f.pot.renounceOwnership()).to.be.revertedWithCustomError(f.pot, "OwnershipCannotBeRenounced");
    });
  });
});
