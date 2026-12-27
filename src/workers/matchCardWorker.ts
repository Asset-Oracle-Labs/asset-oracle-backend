import "dotenv/config";
import { createPublicClient, createWalletClient, defineChain, getAddress, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { database } from "../config/database.js";
import { matchCardSettings, runMatchCardKeeper } from "../services/matchCardKeeper.js";
import { initializeMatchCardStore } from "../services/matchCardStore.js";
import { botAutomationEnabled, botAutomationStatus } from "./automationSwitch.js";

/**
 * Match cards' own bot job (owner, 27 Dec 2026). The cards used to run at the end of the lifecycle job, so when that
 * job ran out of time (27 Dec 2026, from 07:38 Lagos) no card was opened, closed or paid. Here they run on their own:
 * open new cards, put them on chain, close them at lock time, read the results, tally and pay. Exits at once unless
 * MATCH_CARDS_ADDRESS is set (on mainnet, the 27 Dec 2026 contract) and the bot is switched on.
 */
async function main(): Promise<void> {
  const settings = matchCardSettings();
  if (!settings.contract) {
    console.log("Match cards are off (MATCH_CARDS_ADDRESS is not set, or is not this network's Match Cards contract). Nothing to do.");
    return;
  }
  if (!botAutomationEnabled(process.env, NETWORK.name)) {
    console.log(`${botAutomationStatus(process.env, NETWORK.name)} No transaction was submitted.`);
    return;
  }
  const key = process.env.AUTOMATION_PRIVATE_KEY?.trim();
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("AUTOMATION_PRIVATE_KEY must be a dedicated 32-byte private key. No transaction was submitted.");
  const account = privateKeyToAccount(key as Hex);
  const expected = process.env.AUTOMATION_WALLET_ADDRESS?.trim();
  if (!expected || !/^0x[0-9a-fA-F]{40}$/.test(expected) || getAddress(expected) !== getAddress(account.address)) {
    throw new Error("AUTOMATION_PRIVATE_KEY does not match AUTOMATION_WALLET_ADDRESS. No transaction was submitted.");
  }
  const chain = defineChain({
    id: NETWORK.chainId,
    name: NETWORK.chainName,
    nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
    rpcUrls: { default: { http: [getRpcUrl()] } },
    testnet: NETWORK.name === "testnet",
  });
  const publicClient = createPublicClient({ chain, transport: http(chain.rpcUrls.default.http[0]) });
  const walletClient = createWalletClient({ account, chain, transport: http(chain.rpcUrls.default.http[0]) });
  const actualChainId = await publicClient.getChainId();
  if (actualChainId !== NETWORK.chainId) throw new Error(`RPC chain ID mismatch: expected ${NETWORK.chainId}, got ${actualChainId}.`);
  const waitForReceipt = async (hash: Hex) => {
    try {
      return await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown RPC error";
      throw new Error(`Confirmation outcome is unknown for transaction ${hash}. Do not submit a replacement until chain state is checked. RPC detail: ${detail}`);
    }
  };

  try {
    await initializeMatchCardStore();
    const started = Date.now();
    const cards = await runMatchCardKeeper({
      publicClient, walletClient, waitForReceipt, account: account.address, token: NETWORK.feeToken.address as Address, chainId: NETWORK.chainId,
    } as unknown as Parameters<typeof runMatchCardKeeper>[0], settings);
    if (cards.waitingForVerify) {
      console.log("Match cards: waiting for Verify to accept the contract as a requester (the owner's timelock step). Nothing was sent.");
      return;
    }
    const moved = cards.added + cards.created + cards.closed + cards.facts + cards.expired + cards.resolved + cards.tallied + cards.paid;
    console.log(`Match cards: ${moved > 0 ? JSON.stringify({ ...cards, errors: cards.errors.length }) : "nothing to do"} (${Math.round((Date.now() - started) / 1000)}s).`);
    for (const reason of cards.errors.slice(0, 5)) console.warn(`Match cards: ${reason}`);
  } finally {
    await database.end();
  }
}

main().catch((error) => {
  console.error("Match cards job stopped:", error instanceof Error ? error.message : "Unknown error");
  process.exitCode = 1;
});
