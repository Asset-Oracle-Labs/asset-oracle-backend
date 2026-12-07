// The exact mainnet V6 deploy steps (scripts/deployV6Lib.ts) on a local chain, with 18-decimal USDT as on BNB Chain.
import { expect } from "chai";
import { ethers } from "hardhat";
import { deployMainnetV6 } from "../scripts/deployV6Lib";

describe("Mainnet V6 deploy steps", function () {
  for (const decimals of [6, 18]) {
    it(`deploys Verify, Markets V6, exchange, parlays and results, then hands everything to the owner (${decimals} decimals)`, async function () {
      const [deployer, owner, treasury, pool, bot, v1, v2, v3, v4, v5] = await ethers.getSigners();
      const usdt = await (await ethers.getContractFactory("MockStablecoin")).deploy("Tether USD", "USDT", decimals);
      const result = await deployMainnetV6({
        deployer, owner: owner.address, treasury: treasury.address, validatorPool: pool.address, bot: bot.address,
        tokenAddress: await usdt.getAddress(), decimals, stablecoinKind: 1, minimumPerSideWholeTokens: 5n,
        validators: [v1, v2, v3, v4, v5].map((v) => v.address),
      });
      const manager = await ethers.getContractAt("AssetOracleMarketManagerV6", result.managerAddress);
      const exchange = await ethers.getContractAt("AssetOraclePositionExchange", result.exchangeAddress);
      expect(await manager.pendingOwner()).to.equal(owner.address);
      expect(await exchange.pendingOwner()).to.equal(owner.address);
      expect(await manager.hasRole(await manager.MARKET_CREATOR_ROLE(), deployer.address)).to.equal(false);
      expect(await manager.minimumStake(1)).to.equal(2n * 10n ** BigInt(decimals));
      await manager.connect(owner).acceptOwnership();
      expect(await manager.owner()).to.equal(owner.address);
      expect(await manager.hasRole(await manager.MARKET_CREATOR_ROLE(), owner.address)).to.equal(true);
      expect(await manager.hasRole(await manager.MARKET_CREATOR_ROLE(), bot.address)).to.equal(true);
    });
  }
});
