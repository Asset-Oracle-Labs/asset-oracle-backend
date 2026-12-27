// The mainnet Match Cards deploy (scripts/deploy-match-cards-mainnet.ts) against a local copy of the live set: it reads
// the timelock, Verify V2 and Markets V7 back first, deploys with the mainnet fees (2% / 5%), copies Markets V7's
// minimum stake and dispute bond, and offers ownership to the timelock. Then the owner's two steps on the timelock work:
// accept now, and Verify V2's setRequester only after 48 hours.
import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { acceptList, deployNextSet } from "../scripts/deployNextLib";
import { deployMatchCards } from "../scripts/deploy-match-cards-mainnet";

async function liveCopy() {
  const s = await ethers.getSigners();
  const [deployer, owner, treasury, pool, bot, operator, poster, guardian, rules, v1, v2, v3, v4, v5, cardsDeployer] = s;
  const usdt = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", 18);
  const set = await deployNextSet({
    deployer, ownerWallet: owner.address, treasury: treasury.address, validatorPool: pool.address, bot: bot.address,
    quickRoundsOperator: operator.address, potPoster: poster.address, potGuardian: guardian.address, rulesSigner: rules.address,
    tokenAddress: await usdt.getAddress(), decimals: 18, stablecoinKind: 1, validators: [v1, v2, v3, v4, v5].map((v) => v.address),
    quickRoundsAssets: ["BTC"], log: () => undefined,
  });
  const timelock = await ethers.getContractAt("AssetOracleOwnerTimelock", set.timelock);
  await timelock.connect(owner).acceptOwnerships(acceptList(set));
  const live = { timelock: set.timelock, verifyV2: set.verify, marketsV7: set.markets };
  const roles = { owner: owner.address, treasury: treasury.address, validatorPool: pool.address, bot: bot.address, usdt: await usdt.getAddress() };
  return { owner, bot, cardsDeployer, timelock, live, roles };
}

describe("Match Cards mainnet deploy", function () {
  it("deploys with the mainnet fees, offers it to the timelock, and the owner's two steps work", async function () {
    const { owner, bot, cardsDeployer, timelock, live, roles } = await liveCopy();
    const result = await deployMatchCards(cardsDeployer, live, roles, () => undefined);
    const cards = await ethers.getContractAt("AssetOracleMatchCards", result.matchCards);
    expect(await cards.TRADING_FEE_BPS()).to.equal(200n);
    expect(await cards.SETTLEMENT_FEE_BPS()).to.equal(500n);
    expect(result.minStake).to.equal((2n * 10n ** 18n).toString());
    expect(result.disputeBond).to.equal((5n * 10n ** 18n).toString());
    expect(await cards.isCardCreator(bot.address)).to.equal(true);
    expect(await cards.owner()).to.equal(cardsDeployer.address);

    // Step 1: accept through the timelock, at once.
    await timelock.connect(owner).acceptOwnerships(result.ownerSteps.acceptOwnerships);
    expect(await cards.owner()).to.equal(live.timelock);

    // Step 2: schedule Verify V2's setRequester; it can't run before 48 hours.
    const verify = await ethers.getContractAt("AssetOracleVerifyV2", live.verifyV2);
    const { target, data, salt } = result.ownerSteps.scheduleSetRequester;
    await timelock.connect(owner).schedule(target, data, salt);
    await expect(timelock.connect(owner).execute(target, data, salt)).to.be.reverted;
    await time.increase(48 * 3600 + 1);
    await timelock.connect(owner).execute(target, data, salt);
    expect(await verify.isRequester(result.matchCards)).to.equal(true);
  });

  it("refuses a timelock run by another admin, and a deployer that holds a role, before sending anything", async function () {
    const { bot, cardsDeployer, live, roles } = await liveCopy();
    await expect(deployMatchCards(cardsDeployer, live, { ...roles, owner: bot.address }, () => undefined))
      .to.be.rejectedWith(/timelock's admin is not/);
    await expect(deployMatchCards(bot, live, roles, () => undefined)).to.be.rejectedWith(/separate wallet/);
    await expect(deployMatchCards(cardsDeployer, { ...live, verifyV2: live.marketsV7 }, roles, () => undefined)).to.be.rejected;
  });
});
