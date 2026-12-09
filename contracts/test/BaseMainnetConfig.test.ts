import { expect } from "chai";
import { BASE_CHAIN_ID, BASE_DEPLOY_CONFIRMATION, BASE_USDT, BASE_USDT_DECIMALS } from "../scripts/base-config";

describe("Base Mainnet configuration", function () {
  it("pins Base Mainnet and the owner-selected bridged USDT token", function () {
    expect(BASE_CHAIN_ID).to.equal(8453n);
    expect(BASE_USDT).to.equal("0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2");
    expect(BASE_USDT_DECIMALS).to.equal(6);
    expect(BASE_DEPLOY_CONFIRMATION).to.equal("deploy-to-base-mainnet-8453");
  });
});
