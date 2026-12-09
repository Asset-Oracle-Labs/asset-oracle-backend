import "dotenv/config";
import "@nomicfoundation/hardhat-toolbox";
import type { HardhatUserConfig } from "hardhat/config";

const privateKey = process.env.DEPLOYER_PRIVATE_KEY;
const accounts = privateKey ? [privateKey] : [];

// Second-chain readiness: a "custom" network exists only when CUSTOM_CHAIN_RPC_URL and CUSTOM_CHAIN_ID are set.
// With them unset (today) nothing changes; Asset Chain stays the only target.
const customChainId = Number(process.env.CUSTOM_CHAIN_ID || "");
const customRpc = process.env.CUSTOM_CHAIN_RPC_URL?.trim();
const hasCustomChain = Boolean(customRpc) && Number.isSafeInteger(customChainId) && customChainId > 0;
const customExplorerApi = process.env.CUSTOM_CHAIN_EXPLORER_API_URL?.trim();

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.28",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true
    },
    // Version 4 (mainnet) is optimised for size so it stays under the 24 KB contract limit.
    // Version 3 keeps the settings above, so the live testnet bytecode still verifies.
    overrides: {
      "contracts/AssetOracleMarketManagerV4.sol": {
        version: "0.8.28",
        settings: { optimizer: { enabled: true, runs: 1 }, viaIR: true }
      },
      // Version 5 and Verify (the new mainnet pair), sized the same way.
      "contracts/AssetOracleMarketManagerV5.sol": {
        version: "0.8.28",
        settings: { optimizer: { enabled: true, runs: 1 }, viaIR: true }
      },
      // Version 6 (mainnet, 7 Dec 2026), sized the same way.
      "contracts/AssetOracleMarketManagerV6.sol": {
        version: "0.8.28",
        settings: { optimizer: { enabled: true, runs: 1 }, viaIR: true }
      },
      "contracts/AssetOracleVerify.sol": {
        version: "0.8.28",
        settings: { optimizer: { enabled: true, runs: 1 }, viaIR: true }
      }
    }
  },
  paths: {
    sources: "./contracts",
    tests: "./test",
    cache: "./cache",
    artifacts: "./artifacts"
  },
  networks: {
    hardhat: {},
    enugu: {
      url: process.env.ASSET_CHAIN_RPC_URL || "https://enugu-rpc.assetchain.org",
      chainId: 42421,
      accounts
    },
    // Asset Chain mainnet. Separate RPC variable so a testnet RPC override can never be reused here.
    assetchain: {
      url: process.env.ASSET_CHAIN_MAINNET_RPC_URL || "https://mainnet-rpc.assetchain.org",
      chainId: 42420,
      accounts
    },
    bnb: {
      url: process.env.BNB_RPC_URL || "https://bsc-dataseed.bnbchain.org",
      chainId: 56,
      accounts
    },
    // Base Mainnet. Kept separate from the Enugu testnet and existing mainnet RPCs.
    base: {
      url: process.env.BASE_RPC_URL || "https://mainnet.base.org",
      chainId: 8453,
      accounts
    },
    ...(hasCustomChain ? { custom: { url: customRpc as string, chainId: customChainId, accounts } } : {})
  },
  etherscan: {
    apiKey: {
      enugu: process.env.ASSET_CHAIN_EXPLORER_API_KEY || "",
      assetchain: process.env.ASSET_CHAIN_MAINNET_EXPLORER_API_KEY || "",
      ...(hasCustomChain && customExplorerApi ? { custom: process.env.CUSTOM_CHAIN_EXPLORER_API_KEY || "" } : {})
    },
    customChains: [{
      network: "enugu",
      chainId: 42421,
      urls: {
        apiURL: process.env.ASSET_CHAIN_EXPLORER_API_URL || "https://scan-testnet.assetchain.org/api",
        browserURL: "https://scan-testnet.assetchain.org"
      }
    }, {
      network: "assetchain",
      chainId: 42420,
      urls: {
        apiURL: process.env.ASSET_CHAIN_MAINNET_EXPLORER_API_URL || "https://scan.assetchain.org/api",
        browserURL: "https://scan.assetchain.org"
      }
    }, ...(hasCustomChain && customExplorerApi ? [{
      network: "custom",
      chainId: customChainId,
      urls: {
        apiURL: customExplorerApi,
        browserURL: (process.env.CUSTOM_CHAIN_EXPLORER_URL || customExplorerApi.replace(/\/api\/?$/, "")).replace(/\/$/, "")
      }
    }] : [])]
  }
};

export default config;
