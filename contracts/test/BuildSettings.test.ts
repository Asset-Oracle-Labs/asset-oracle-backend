// Final review (22 Dec 2026), section 7 item 1 and AUD-I9: the next contract set builds with solc 0.8.28, viaIR,
// 200 optimizer runs and the paris EVM, set explicitly. Asset Chain runs paris.
import { expect } from "chai";
import { artifacts } from "hardhat";

const NEXT_SET = [
  "AssetOracleRewardsPot", "AssetOracleVerifyV2", "AssetOracleMarketManagerV7", "AssetOraclePositionExchangeV2",
  "AssetOracleParlayV2", "QuickRoundsV2", "AssetOracleAgentAllowance", "AssetOracleResults",
];

describe("Build settings for the next contract set", function () {
  for (const name of NEXT_SET) {
    it(`${name}: solc 0.8.28, viaIR, 200 runs, paris`, async function () {
      const info = await artifacts.getBuildInfo(`contracts/${name}.sol:${name}`);
      expect(info, `no build info for ${name}`).to.not.equal(undefined);
      const settings = info!.input.settings as { viaIR?: boolean; evmVersion?: string; optimizer: { enabled?: boolean; runs?: number } };
      expect(info!.solcVersion).to.equal("0.8.28");
      expect(settings.viaIR).to.equal(true);
      expect(settings.evmVersion).to.equal("paris");
      expect(settings.optimizer.enabled).to.equal(true);
      expect(settings.optimizer.runs).to.equal(200);
    });
  }
});
