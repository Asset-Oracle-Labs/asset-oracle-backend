import "dotenv/config";
import { createPublicClient, createWalletClient, defineChain, fallback, getAddress, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { EVM_CHAINS } from "../config/chainRegistry.js";
import { notifyOnce } from "../services/telegramNotifier.js";
import { dueBoundaries, guardReference, jumpConfirmed, MAX_MOVE_BPS, priceJumpTooLarge, referenceIsOlder, configuredQuickAssets, quickRoundsOnOtherChains, QUICK_ASSETS, readMedianQuickPrice, readQuickPrice, recordInBatchOrSingly, ROUND_SECONDS, sourceName, type QuickAsset, type QuickPrice } from "../services/quickRoundsPrice.js";
import { adminCard } from "../services/adminMessages.js";
import { checkRecordedPrices, rememberOwnPrices, sendWithoutSavedNote } from "../services/quickRoundsPriceWatch.js";

/**
 * Quick Rounds bot (5-minute up/down on Bitcoin, Ethereum, gold, Solana and BNB: one contract per asset, one operator
 * wallet for all of them, handled one after another so its transactions never clash). Each run records the price for every 5-minute boundary that is at
 * least 90 seconds old and still inside the contract's 30-minute window, in one transaction. Missed boundaries
 * (after a restart) are caught up the same way; a boundary that can't be priced in time is refunded by the contract.
 * It uses its own operator wallet, so it never competes with the Markets bot for transaction order.
 * Exits at once unless QUICK_ROUNDS_OPERATOR_PRIVATE_KEY and at least one asset's address are set
 * (QUICK_ROUNDS_ADDRESS for Bitcoin; QUICK_ROUNDS_ETH_ADDRESS, QUICK_ROUNDS_GOLD_ADDRESS, QUICK_ROUNDS_SOL_ADDRESS, QUICK_ROUNDS_BNB_ADDRESS).
 *
 * Next contract version: the same run also serves Quick Rounds on other chains (BNB Chain, Base) listed in
 * EVM_CHAINS_JSON, each with its own operator key (see quickRoundsOnOtherChains). A chain's failure never stops the
 * others, and with none listed nothing changes.
 */
const abi = parseAbi([
  "function operator() view returns (address)",
  "function priceAt(uint64 time) view returns (uint256 price, uint8 source, uint64 recordedAt)",
  "function recordPrices(uint64[] times, uint256[] prices, uint8[] sources)",
]);
/** Warn the admins when a boundary is this old and still has no price (it is refunded at 30 minutes). */
const ALERT_AFTER_SECONDS = 15 * 60;

async function main(): Promise<void> {
  let failed = 0;
  const key = process.env.QUICK_ROUNDS_OPERATOR_PRIVATE_KEY?.trim();
  const assets = configuredQuickAssets();
  if (!key || assets.length === 0) {
    console.log("Quick Rounds is off (QUICK_ROUNDS_OPERATOR_PRIVATE_KEY or every Quick Rounds address not set); nothing to do.");
  } else {
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("QUICK_ROUNDS_OPERATOR_PRIVATE_KEY must be a 32-byte private key.");
    const chain = defineChain({
      id: NETWORK.chainId,
      name: NETWORK.chainName,
      nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
      rpcUrls: { default: { http: [getRpcUrl()] } },
    });
    const account = privateKeyToAccount(key as Hex);
    const publicClient = createPublicClient({ chain, transport: http() });
    const walletClient = createWalletClient({ account, chain, transport: http() });
    // One asset failing (a bad address, an exchange outage) never stops the others.
    for (const { asset, address } of assets) {
      try {
        await runAsset(asset, address, account.address, publicClient, walletClient);
      } catch (error) {
        failed++;
        console.error(`Quick Rounds ${asset} stopped:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
  }
  failed += await runOtherChains();
  if (failed > 0) process.exitCode = 1;
}

/** Quick Rounds on BNB Chain, Base and any other chain listed with Quick Rounds contracts (next contract version). */
async function runOtherChains(): Promise<number> {
  let failed = 0;
  for (const other of quickRoundsOnOtherChains(EVM_CHAINS)) {
    if (!other.key) {
      console.log(`Quick Rounds on ${other.name}: QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_${other.chainId} not set; skipped.`);
      continue;
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(other.key)) {
      failed++;
      console.error(`Quick Rounds on ${other.name}: QUICK_ROUNDS_OPERATOR_PRIVATE_KEY_${other.chainId} must be a 32-byte private key.`);
      continue;
    }
    const registry = EVM_CHAINS.find((item) => item.chainId === other.chainId)!;
    const chain = defineChain({
      id: registry.chainId,
      name: registry.name,
      nativeCurrency: registry.nativeCurrency,
      rpcUrls: { default: { http: [...registry.rpcUrls] } },
    });
    const transport = fallback(registry.rpcUrls.map((url) => http(url, { retryCount: 1, retryDelay: 300 })));
    const account = privateKeyToAccount(other.key as Hex);
    const publicClient = createPublicClient({ chain, transport });
    const walletClient = createWalletClient({ account, chain, transport });
    try {
      const actual = await publicClient.getChainId();
      if (actual !== registry.chainId) throw new Error(`RPC reports chain ${actual}, expected ${registry.chainId}`);
    } catch (error) {
      failed++;
      console.error(`Quick Rounds on ${other.name} stopped:`, error instanceof Error ? error.message : "Unknown error");
      continue;
    }
    for (const { asset, address } of other.assets) {
      try {
        await runAsset(asset, address, account.address, publicClient as never, walletClient as never, { chainId: registry.chainId, name: registry.name });
      } catch (error) {
        failed++;
        console.error(`Quick Rounds ${asset} on ${other.name} stopped:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
  }
  return failed;
}

async function runAsset(
  asset: QuickAsset, address: string, operatorAddress: `0x${string}`,
  publicClient: ReturnType<typeof createPublicClient>, walletClient: ReturnType<typeof createWalletClient>,
  otherChain?: { chainId: number; name: string },
): Promise<void> {
  // On another chain, the label names it and the saved notes and alerts are kept apart from the default chain's
  // (the contracts may share an address across chains).
  const label = `${asset === "GOLD" ? "Gold" : asset}${otherChain ? ` on ${otherChain.name}` : ""}`;
  const watchKey = (address: string) => (otherChain ? `${otherChain.chainId}:${address}` : address);
  const alertKey = otherChain ? `${asset}:${otherChain.chainId}:` : asset === "BTC" ? "" : `${asset}:`;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error(`${QUICK_ASSETS[asset].envAddress} is not a valid address.`);
  const contract = getAddress(address);
  const operator = await publicClient.readContract({ address: contract, abi, functionName: "operator" });
  if (getAddress(operator) !== operatorAddress) {
    throw new Error(`QUICK_ROUNDS_OPERATOR_PRIVATE_KEY is for ${operatorAddress}, but the ${asset} contract's operator is ${operator}. Nothing sent.`);
  }

  // Chain time, not this server's clock: the contract checks block time.
  const block = await publicClient.getBlock();
  const now = Number(block.timestamp);
  const missing: number[] = [];
  const recorded = new Map<number, bigint>();
  for (const time of dueBoundaries(now)) {
    const [price] = await publicClient.readContract({ address: contract, abi, functionName: "priceAt", args: [BigInt(time)] });
    if (price === 0n) missing.push(time);
    else recorded.set(time, price);
  }
  // Security audit 12 Dec 2026 (finding 4): tell the owner about any price this bot didn't send. Never throws.
  const readPrice = async (time: number): Promise<bigint> => {
    const [price] = await publicClient.readContract({ address: contract, abi, functionName: "priceAt", args: [BigInt(time)] });
    return price;
  };
  await checkRecordedPrices({ asset, label, contract: watchKey(contract), nowSeconds: now, recorded, readPrice });
  if (missing.length === 0) {
    console.log(`Quick Rounds ${asset}: every due boundary already has its price.`);
    return;
  }

  const ready: QuickPrice[] = [];
  // Boundaries with no earlier price to compare against (a restart after a long gap): recorded unchecked, so alerted.
  const unchecked = new Set<number>();
  // Each new price is compared with the newest earlier price (already on-chain, or read in this run), normally the
  // boundary 5 minutes before it.
  const known = new Map<number, bigint>();
  const previousPrice = async (time: number): Promise<bigint> => {
    if (known.has(time)) return known.get(time)!;
    const [price] = await publicClient.readContract({ address: contract, abi, functionName: "priceAt", args: [BigInt(time)] });
    known.set(time, price);
    return price;
  };
  for (const time of missing) {
    try {
      // Mainnet (security review, 7 Dec 2026): the middle of three exchanges. Testnet's contract takes only one source.
      const reading = NETWORK.name === "mainnet" ? await readMedianQuickPrice(time, console.log, asset) : await readQuickPrice(time, console.log, asset);
      // Deep audit D7: if the boundary just before is blank, compare with the newest earlier price (within 30 minutes),
      // because the contract checks nothing in that case.
      const reference = await guardReference(time, previousPrice);
      if (!reference) unchecked.add(time);
      const previous = reference?.price ?? 0n;
      let confirmedJump = false;
      if (priceJumpTooLarge(previous, reading.price) && referenceIsOlder(reference!.time, time)) {
        // The boundary just before is blank, so the contract won't check this move. A real move (owner's report,
        // 22 Dec 2026: Zcash up 15% in a quarter of an hour) is accepted once two exchanges agree on it.
        const check = await jumpConfirmed(time, asset, reading.price, NETWORK.name === "mainnet", console.log);
        const seen = check.closes.map((item) => `${item.name} ${Number(item.price) / 1e8}`).join(", ") || "none";
        if (check.confirmed) {
          confirmedJump = true;
          console.log(`Quick Rounds ${asset}: big move at ${new Date(time * 1000).toISOString().slice(11, 16)} UTC confirmed by two exchanges (${seen}); recording it.`);
        } else {
          console.error(`Quick Rounds ${asset}: big move at ${new Date(time * 1000).toISOString().slice(11, 16)} UTC not confirmed by a second exchange (${seen}).`);
        }
      }
      if (!confirmedJump && priceJumpTooLarge(previous, reading.price)) {
        const when = new Date(time * 1000).toISOString().slice(11, 16);
        const move = (Number(reading.price - previous) / Number(previous)) * 100;
        const minutes = (time - reference!.time) / 60;
        console.error(`Quick Rounds ${asset}: refused ${when} UTC price ${Number(reading.price) / 1e8} USD (${move.toFixed(2)}% from the price ${minutes} minutes before).`);
        await notifyOnce(
          `quick-rounds-jump:${alertKey}${time}`,
          adminCard({
            icon: "⚠️", title: `Quick Rounds: ${label} price for ${when} UTC not recorded`,
            lines: [minutes > ROUND_SECONDS / 60 ? "No second exchange confirmed this move, so the bot ignored it and keeps checking." : "The contract refuses a move this big from the price just before it, so the bot ignored it and keeps checking."],
            facts: [[`Move in ${minutes} min`, `${move.toFixed(2)}%`], ["Limit", `${Number(MAX_MOVE_BPS) / 100}%`]],
            action: "Nothing to do now. If no believable price comes within 30 minutes, the rounds that need it are refunded.",
            tagOwner: false,
          }),
          "admin",
        ).catch(() => undefined);
        continue;
      }
      known.set(time, reading.price);
      ready.push(reading);
    } catch (error) {
      const age = now - time;
      const when = new Date(time * 1000).toISOString().slice(11, 16);
      console.error(`Quick Rounds ${asset}: no price for ${when} UTC yet (${error instanceof Error ? error.message : "unknown"}).`);
      if (age >= ALERT_AFTER_SECONDS) {
        await notifyOnce(
          `quick-rounds-price:${alertKey}${time}`,
          adminCard({
            icon: "⚠️", title: `Quick Rounds: no ${label} price for ${when} UTC`,
            facts: [["Sources", NETWORK.name === "mainnet" ? "Coinbase, Binance and Kraken" : "Coinbase and Binance"], ["Missing for", `${Math.floor(age / 60)} minutes`]],
            action: "Nothing to do now. If it is still missing at 30 minutes, the rounds that need it are refunded automatically.",
            tagOwner: false,
          }),
          "admin",
        ).catch(() => undefined);
      }
    }
  }
  if (ready.length === 0) return;

  // Remembered before sending, so the watch above never mistakes the bot's own prices for someone else's.
  if (!await rememberOwnPrices(watchKey(contract), ready)) {
    const times = ready.map((item) => item.time);
    const list = times.map((time) => new Date(time * 1000).toISOString().slice(11, 16)).join(", ");
    if (!sendWithoutSavedNote(times, now)) {
      // The next run (about 30 seconds later) tries again; the contract accepts a price for 30 minutes.
      throw new Error(`held back the ${list} UTC price(s) because the database didn't take the bot's note of them; trying again on the next run.`);
    }
    console.warn(`Quick Rounds ${asset}: sending the ${list} UTC price(s) without a database note, because a boundary is close to being refunded. The note is kept on this server for the check.`);
  }
  const send = async (batch: readonly QuickPrice[]) => {
    const hash = await walletClient.writeContract({
      account: walletClient.account!,
      chain: walletClient.chain,
      address: contract,
      abi,
      functionName: "recordPrices",
      args: [batch.map((item) => BigInt(item.time)), batch.map((item) => item.price), batch.map((item) => item.source)],
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
    for (const item of batch) {
      console.log(
        `Quick Rounds ${asset}: ${receipt.status === "success" ? "recorded" : "FAILED to record"} ${new Date(item.time * 1000).toISOString()} ` +
          `= ${Number(item.price) / 1e8} USD (${sourceName(item.source, asset)}) tx ${hash}`,
      );
    }
    return receipt.status === "success";
  };
  // Final review L6: one refused boundary no longer holds back the rest; each is retried on its own.
  const { recorded: sent, refused } = await recordInBatchOrSingly(ready, send);
  for (const item of sent.filter((entry) => unchecked.has(entry.time))) {
    const when = new Date(item.time * 1000).toISOString().slice(11, 16);
    await notifyOnce(
      `quick-rounds-unchecked:${alertKey}${item.time}`,
      adminCard({
        icon: "⚠️", title: `Quick Rounds: ${label} price for ${when} UTC recorded with nothing to compare against`,
        lines: ["There was no price in the half hour before, so this one wasn't checked against an earlier price. It becomes the reference for the next prices."],
        facts: [["Price", `${Number(item.price) / 1e8} USD`], ["Source", sourceName(item.source, asset)]],
        action: "Check it against an exchange. If it's wrong, pause Quick Rounds for this asset.",
        tagOwner: true,
      }),
      "admin",
    ).catch(() => undefined);
  }
  if (refused.length > 0) {
    const list = refused.map((item) => new Date(item.time * 1000).toISOString().slice(11, 16)).join(", ");
    throw new Error(`${asset} recordPrices refused for ${list} UTC${sent.length > 0 ? ` (${sent.length} other boundaries recorded)` : ""}`);
  }
  if (sent.length > 1) console.log(`Quick Rounds ${asset}: caught up ${sent.length} boundaries (${ROUND_SECONDS / 60}-minute rounds).`);
}

main()
  .catch((error) => {
    console.error("Quick Rounds worker stopped:", error instanceof Error ? error.message : "Unknown error");
    process.exitCode = 1;
  })
  .finally(() => database.end().catch(() => undefined));
