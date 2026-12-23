// The next contract set's deployment steps (scripts/deployNextLib.ts) on a local chain: the review's order, the one-time
// agent gateways set and read back in the same run (AUD-M3), every check before any ownership offer, and the hand-over
// to the new owner (the owner's own wallet). The pot poster can't be the bot wallet (AUD-M7).
import { expect } from "chai";
import { ethers } from "hardhat";
import { NEXT_SET_VALUES, acceptList, checkNextSet, deployNextSet, nextSetRoleProblems } from "../scripts/deployNextLib";

async function setup(decimals: number) {
  const s = await ethers.getSigners();
  const [deployer, owner, treasury, pool, bot, operator, poster, guardian, rules, v1, v2, v3, v4, v5] = s;
  const usdt = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", decimals);
  const input = {
    deployer, ownerWallet: owner.address, treasury: treasury.address, validatorPool: pool.address, bot: bot.address,
    quickRoundsOperator: operator.address, potPoster: poster.address, potGuardian: guardian.address, rulesSigner: rules.address,
    tokenAddress: await usdt.getAddress(), decimals, stablecoinKind: 1, validators: [v1, v2, v3, v4, v5].map((v) => v.address),
    quickRoundsAssets: ["BTC", "ETH", "GOLD"], log: () => undefined,
  };
  return { s, owner, bot, usdt, input };
}

describe("Next contract set deploy steps", function () {
  for (const decimals of [18, 6]) {
    it(`deploys and wires the whole set, checks it, then offers it to the new owner (${decimals} decimals)`, async function () {
      const { owner, input } = await setup(decimals);
      const addresses = await deployNextSet(input);
      const unit = 10n ** BigInt(decimals);
      const markets = await ethers.getContractAt("AssetOracleMarketManagerV7", addresses.markets);
      const allowance = await ethers.getContractAt("AssetOracleAgentAllowance", addresses.agentAllowance);
      expect(await markets.agentGateway()).to.equal(addresses.agentAllowance);
      expect(await markets.minimumStake(1)).to.equal(2n * unit);
      expect(await allowance.ceiling()).to.equal(10_000n * unit);
      expect(Object.keys(addresses.quickRounds)).to.deep.equal(["BTC", "ETH", "GOLD"]);
      // The owner's wallet takes over the whole set through the timelock in one call.
      const timelock = await ethers.getContractAt("AssetOracleOwnerTimelock", addresses.timelock);
      await timelock.connect(owner).acceptOwnerships(acceptList(addresses));
      await checkNextSet(addresses, { ...input, values: NEXT_SET_VALUES, owner: addresses.timelock, pendingOwner: null });
      // Markets V7 gives the new owner (the timelock) the creator roles and takes them from the deployer.
      expect(await markets.hasRole(await markets.MARKET_CREATOR_ROLE(), addresses.timelock)).to.equal(true);
      expect(await markets.hasRole(await markets.MARKET_CREATOR_ROLE(), input.deployer.address)).to.equal(false);
    });
  }

  it("the check finds a wrong value", async function () {
    const { input } = await setup(18);
    const addresses = await deployNextSet(input);
    await expect(checkNextSet(addresses, { ...input, values: { ...NEXT_SET_VALUES, minimumStake: 3n }, owner: input.deployer.address, pendingOwner: addresses.timelock }))
      .to.be.rejectedWith(/minimum stake is wrong/);
  });

  it("refuses the bot wallet as the pot poster, a repeated role, or the wrong number of validators, before sending anything", async function () {
    const { bot, input } = await setup(18);
    const before = await ethers.provider.getTransactionCount(input.deployer.address);
    await expect(deployNextSet({ ...input, potPoster: bot.address })).to.be.rejectedWith(/pot poster is the same address as bot/);
    await expect(deployNextSet({ ...input, potGuardian: input.ownerWallet })).to.be.rejectedWith(/same address as owner wallet/);
    await expect(deployNextSet({ ...input, validators: input.validators.slice(0, 4) })).to.be.rejectedWith(/five validators/);
    expect(await ethers.provider.getTransactionCount(input.deployer.address)).to.equal(before);
    expect(nextSetRoleProblems({ ...input, deployer: input.deployer.address, validatorPool: input.treasury })).to.deep.equal([]);
  });
});
