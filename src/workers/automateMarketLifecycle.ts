import "dotenv/config";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  keccak256,
  parseEventLogs,
  toBytes,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { database } from "../config/database.js";
import {
  CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
  HUMAN_VALIDATOR_ADDRESSES,
} from "../config/assetOracle.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { loadFeeTokenDecimals } from "../services/feeToken.js";
import { createMarketPublicationAttempt, getLatestMarketPublicationAttempt, initializeMarketStore, listMarketProposals, listAutomatedMarketProposals, recordOnchainPublication, seedLegacyMarketPublicationAttempts, updateMarketPublicationAttempt } from "../services/marketStore.js";
import { notifyOnce } from "../services/telegramNotifier.js";
import { processExpiredChangeRequests } from "../services/proposalChangeExpiry.js";
import { buildPublicationFailureMessage, outcomeLabel } from "../services/notificationMessages.js";
import {
  REMINDER_LEAD_MS,
  buildExpiredDigest,
  buildFinalizedDigest,
  buildPublishedDigest,
  buildRefundableDigest,
  buildVoteReminder,
  voteByMs,
  type ExpiredItem,
  type FinalizedItem,
  type PublishedItem,
  type RefundableItem,
  type VoteReminderItem,
} from "../services/botDigests.js";
import { buildChangeExpiryMessage, buildClosedDigest, buildCouldNotDigest, type ClosedItem, type CouldNotItem } from "../services/lifecycleAlerts.js";
import { approvalItemsFromProposals, listCandidateApprovalItems, sendApprovalAlerts, sendDigestOnce } from "../services/botAlerts.js";
import { getResolutionRecommendation } from "../services/marketResolutionVerification.js";

const FEE_TOKEN = NETWORK.feeToken.address as Address;
const STABLECOIN_INDEX = NETWORK.feeToken.stablecoinIndex;
const EXPLORER = process.env.ASSET_CHAIN_EXPLORER_URL || NETWORK.explorerUrl;
const WORKER_KEY = NETWORK.workerKey;
// How long validators have to vote after close, and the dispute window after a result. New markets use
// 3 hours; markets published in the short 1-hour trial (3600) are still accepted when a market is recovered.
// Keep in sync with publicationVerification.ts and the frontend publisher.
const CHALLENGE_PERIOD_SECONDS = 10800n;
const LEGACY_CHALLENGE_PERIOD_SECONDS = 3600n;
const MAX_MARKETS_PER_RUN = 500;
const MAX_PAYOUT_BATCHES_PER_RUN = 10;
const PAYOUT_BATCH_SIZE = 50n;
const DISPUTE_RESOLUTION_TIMEOUT_SECONDS = 7n * 24n * 60n * 60n;
// One lock per network: testnet keeps its historical key (42421001), mainnet gets its own, so a
// testnet run can never block mainnet settlement when both share one database.
const LIFECYCLE_LOCK_KEY = NETWORK.chainId * 1000 + 1;
import { buildMarketScanIds, orderMarketIdsFromCursor, nextMarketCursor } from "./marketLifecycleScheduling.js";
import { findLogInBlockRanges } from "./marketLifecycleLogRecovery.js";
import {
  canProcessPayoutBatch,
  getPayoutBatchSize,
  isDisputeRefundDue,
  isMarketClosable,
  isMarketFinalizable,
  isUnresolvedRefundDue,
  normalizePayoutStartIndex,
  isProposalExpiredForNewPublication,
} from "./marketLifecyclePolicy.js";

const chain = defineChain({
  id: NETWORK.chainId,
  name: NETWORK.chainName,
  nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
  rpcUrls: { default: { http: [getRpcUrl()] } },
  blockExplorers: { default: { name: `${NETWORK.chainName} Explorer`, url: EXPLORER } },
  testnet: NETWORK.name === "testnet",
});

/** True when the API recommendation for this market is ready, so validators have something to vote on. */
async function hasRecommendation(resolutionRules: string): Promise<boolean> {
  try {
    const proposalId = (JSON.parse(resolutionRules) as { proposalId?: unknown }).proposalId;
    if (typeof proposalId !== "string") return true;
    return (await getResolutionRecommendation(proposalId)) !== null;
  } catch {
    // If we cannot tell, a reminder is safer than silence.
    return true;
  }
}

const managerAbi = [
  { type: "function", name: "marketCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "participantCountByMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "claimCountByMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "distributePayouts", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }, { name: "startIndex", type: "uint256" }, { name: "batchSize", type: "uint256" }], outputs: [] },
  { type: "function", name: "refundTimedOutMarket", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }], outputs: [] },
  { type: "function", name: "refundDisputedTimeout", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }], outputs: [] },
  { type: "function", name: "getMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "market", type: "tuple", components: [
    { name: "id", type: "uint256" }, { name: "creator", type: "address" }, { name: "marketType", type: "uint8" }, { name: "stablecoin", type: "uint8" },
    { name: "question", type: "string" }, { name: "resolutionRules", type: "string" }, { name: "evidenceSource", type: "string" },
    { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" }, { name: "resolvedAt", type: "uint64" },
    { name: "totalYes", type: "uint256" }, { name: "totalNo", type: "uint256" }, { name: "totalStaked", type: "uint256" },
    { name: "outcome", type: "uint8" }, { name: "status", type: "uint8" }, { name: "evidenceHash", type: "bytes32" },
  ] }] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "hasRole", stateMutability: "view", inputs: [{ name: "role", type: "bytes32" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "validatorRosterConfigured", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "validators", stateMutability: "view", inputs: [{ name: "index", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "stablecoins", stateMutability: "view", inputs: [{ name: "", type: "uint8" }], outputs: [{ name: "token", type: "address" }, { name: "decimals", type: "uint8" }, { name: "enabled", type: "bool" }] },
  { type: "function", name: "createMarket", stateMutability: "nonpayable", inputs: [
    { name: "stablecoin", type: "uint8" }, { name: "question", type: "string" }, { name: "resolutionRules", type: "string" },
    { name: "evidenceSource", type: "string" }, { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" },
  ], outputs: [{ name: "marketId", type: "uint256" }] },
  { type: "function", name: "createAutomatedMarket", stateMutability: "nonpayable", inputs: [
    { name: "stablecoin", type: "uint8" }, { name: "question", type: "string" }, { name: "resolutionRules", type: "string" },
    { name: "evidenceSource", type: "string" }, { name: "closeTime", type: "uint64" }, { name: "challengePeriod", type: "uint64" },
  ], outputs: [{ name: "marketId", type: "uint256" }] },
  { type: "function", name: "closeMarket", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }], outputs: [] },
  { type: "function", name: "finalizeMarket", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }], outputs: [] },
  { type: "event", name: "MarketCreated", anonymous: false, inputs: [
    { indexed: true, name: "marketId", type: "uint256" }, { indexed: true, name: "creator", type: "address" },
    { indexed: false, name: "stablecoin", type: "uint8" }, { indexed: false, name: "closeTime", type: "uint64" },
    { indexed: false, name: "question", type: "string" },
  ] },
  { type: "event", name: "MarketClosed", anonymous: false, inputs: [{ indexed: true, name: "marketId", type: "uint256" }] },
  { type: "event", name: "MarketFinalized", anonymous: false, inputs: [{ indexed: true, name: "marketId", type: "uint256" }, { indexed: false, name: "outcome", type: "uint8" }] },
] as const;

function requiredPrivateKey(): Hex {
  const raw = process.env.AUTOMATION_PRIVATE_KEY?.trim();
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("AUTOMATION_PRIVATE_KEY must be a dedicated 32-byte private key. No chain transactions were submitted.");
  }
  return raw as Hex;
}

async function main(): Promise<void> {
  if (process.env.ASSET_ORACLE_NEW_CONTRACT_VERIFIED !== "true") {
    throw new Error("ASSET_ORACLE_NEW_CONTRACT_VERIFIED must be true after deployment preflight. Lifecycle worker stopped before database access or transactions.");
  }
  if (process.env.ASSET_CHAIN_ID && Number(process.env.ASSET_CHAIN_ID) !== NETWORK.chainId) {
    throw new Error(`This worker is configured for ${NETWORK.label} and refuses any chain ID other than ${NETWORK.chainId}.`);
  }
  const account = privateKeyToAccount(requiredPrivateKey());
  const expectedAutomationWallet = process.env.AUTOMATION_WALLET_ADDRESS?.trim();
  if (!expectedAutomationWallet || !/^0x[0-9a-fA-F]{40}$/.test(expectedAutomationWallet) || getAddress(expectedAutomationWallet) !== getAddress(account.address)) {
    throw new Error("AUTOMATION_PRIVATE_KEY does not match the configured dedicated AUTOMATION_WALLET_ADDRESS. No transaction was submitted.");
  }
  if (!CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS || !/^0x[0-9a-fA-F]{40}$/.test(CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS)) {
    throw new Error(`New ${NETWORK.label} market manager address is not configured. No transaction was submitted.`);
  }
  const manager = getAddress(CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS);
  const publicClient = createPublicClient({ chain, transport: http(chain.rpcUrls.default.http[0]) });
  const walletClient = createWalletClient({ account, chain, transport: http(chain.rpcUrls.default.http[0]) });
  const waitForReceipt = async (hash: Hex) => {
    try {
      return await publicClient.waitForTransactionReceipt({ hash, confirmations: 1 });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown RPC error";
      throw new Error(`Confirmation outcome is unknown for transaction ${hash}. Do not submit a replacement until chain state is checked. RPC detail: ${detail}`);
    }
  };

  const actualChainId = await publicClient.getChainId();
  if (actualChainId !== NETWORK.chainId) throw new Error(`RPC chain ID mismatch: expected ${NETWORK.chainId}, got ${actualChainId}`);
  const code = await publicClient.getBytecode({ address: manager });
  if (!code || code === "0x") throw new Error("No contract bytecode found at the configured market manager.");
  const roster = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "validatorRosterConfigured" });
  if (!roster) throw new Error("Validator roster is not configured; automation stopped.");
  for (let index = 0; index < HUMAN_VALIDATOR_ADDRESSES.length; index++) {
    const configuredValidator = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "validators", args: [BigInt(index)] });
    if (getAddress(configuredValidator) !== getAddress(HUMAN_VALIDATOR_ADDRESSES[index])) {
      throw new Error(`Validator roster mismatch at index ${index}; expected ${HUMAN_VALIDATOR_ADDRESSES[index]}, got ${configuredValidator}. Automation stopped.`);
    }
  }
  const feeTokenDecimals = await loadFeeTokenDecimals(NETWORK);
  const token = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "stablecoins", args: [STABLECOIN_INDEX] });
  if (!token[2] || getAddress(token[0]) !== getAddress(FEE_TOKEN) || Number(token[1]) !== feeTokenDecimals) {
    throw new Error(`Canonical manager ${NETWORK.feeToken.symbol} configuration failed validation; automation stopped.`);
  }

  const [manualCreatorRole, automatedCreatorRole] = await Promise.all([
    publicClient.readContract({ address: manager, abi: managerAbi, functionName: "hasRole", args: [keccak256(toBytes("MARKET_CREATOR_ROLE")), account.address] }),
    publicClient.readContract({ address: manager, abi: managerAbi, functionName: "hasRole", args: [keccak256(toBytes("AUTOMATED_MARKET_CREATOR_ROLE")), account.address] }),
  ]);
  if (!manualCreatorRole || !automatedCreatorRole) {
    throw new Error(`Automation wallet ${account.address} must have both MARKET_CREATOR_ROLE and AUTOMATED_MARKET_CREATOR_ROLE on the ${NETWORK.label} manager.`);
  }

  // Prevent overlapping cron runs from submitting duplicate transactions.
  const lockClient = await database.connect();
  let lockAcquired = false;
  try {
    const lock = await lockClient.query("SELECT pg_try_advisory_lock($1) AS locked", [LIFECYCLE_LOCK_KEY]);
    lockAcquired = Boolean(lock.rows[0]?.locked);
  } catch (error) {
    lockClient.release();
    await database.end().catch(() => undefined);
    throw error;
  }
  if (!lockAcquired) {
    lockClient.release();
    await database.end();
    console.log("Another lifecycle worker is running; exiting without changes.");
    return;
  }

  try {
    await initializeMarketStore();
    // Legacy reconciliation only applies to markets broadcast on testnet before attempts were tracked.
    const legacyAttemptsSeeded = NETWORK.name === "testnet"
      ? await seedLegacyMarketPublicationAttempts({ chainId: actualChainId, managerAddress: manager })
      : 0;
    if (legacyAttemptsSeeded > 0) console.warn(`Seeded ${legacyAttemptsSeeded} legacy publication attempts for one-time on-chain reconciliation.`);
    await database.query(`CREATE TABLE IF NOT EXISTS market_lifecycle_transactions (id BIGSERIAL PRIMARY KEY, chain_id INTEGER NOT NULL CHECK (chain_id = ${NETWORK.chainId}), manager_address TEXT NOT NULL, market_id TEXT NOT NULL, transaction_type TEXT NOT NULL, transaction_hash TEXT NOT NULL UNIQUE, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);

    await database.query(`
      CREATE TABLE IF NOT EXISTS market_lifecycle_payout_progress (
        market_id TEXT PRIMARY KEY,
        next_index INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await database.query(`
      CREATE TABLE IF NOT EXISTS market_lifecycle_worker_state (
        worker_key TEXT PRIMARY KEY,
        next_market_id INTEGER NOT NULL DEFAULT 1,
        next_payout_market_id INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await database.query(`
      INSERT INTO market_lifecycle_worker_state (worker_key)
      VALUES ('${WORKER_KEY}')
      ON CONFLICT (worker_key) DO NOTHING
    `);
    const workerState = await database.query<{ next_market_id: number; next_payout_market_id: number }>(
      "SELECT next_market_id, next_payout_market_id FROM market_lifecycle_worker_state WHERE worker_key = $1",
      [WORKER_KEY],
    );
    let nextPayoutMarketId = Number(workerState.rows[0]?.next_payout_market_id ?? 1);
    const [manualProposals, automatedProposals] = await Promise.all([listMarketProposals(), listAutomatedMarketProposals()]);
    const proposals = [...manualProposals, ...automatedProposals];
    let marketCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "marketCount" });

    // Tell the market creators about new markets in one table, and remind them an hour before each
    // approve-by time. Only recent, still-open items are included, so old backlog never floods Telegram.
    // A failed alert must never affect publication or settlement.
    try {
      const candidateItems = await listCandidateApprovalItems().catch(() => []);
      await sendApprovalAlerts([...approvalItemsFromProposals(automatedProposals), ...candidateItems]);
    } catch (error) {
      console.error("Could not send approval alerts:", error instanceof Error ? error.message : "Unknown error");
    }

    // Publish only proposals already explicitly approved by the admin. The proposal UUID
    // is embedded in resolutionRules so a retry can reconcile an on-chain success safely.
    // A proposal that cannot be published safely is reported and skipped; it must never
    // stop the settlement loop below, which closes, finalizes and pays out other markets.
    let publicationFailures = 0;
    // Collected during this run and announced as one table per kind at the end of the settlement loop.
    const publishedThisRun: PublishedItem[] = [];
    const expiredThisRun: Array<ExpiredItem & { id: string }> = [];
    const finalizedThisRun: Array<FinalizedItem> = [];
    const refundableThisRun: RefundableItem[] = [];
    const closedThisRun: ClosedItem[] = [];
    const couldNotThisRun: CouldNotItem[] = [];
    const reminderRows: VoteReminderItem[] = [];
    // Every on-chain market, read at most once per run and only if a proposal needs reconciling.
    // Previously each stuck proposal re-read every market, so a few stuck proposals multiplied
    // the RPC calls of every run.
    type ScannedMarket = { id: number; question: string; resolutionRules: string; marketType: number; challengePeriod: bigint };
    let scannedMarkets: ScannedMarket[] | null = null;
    const scanAllMarkets = async () => {
      if (scannedMarkets) return scannedMarkets;
      const count = Number(await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "marketCount" }));
      const rows: ScannedMarket[] = [];
      for (let id = 1; id <= count; id++) {
        const existing = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [BigInt(id)] });
        rows.push({ id, question: existing.question, resolutionRules: existing.resolutionRules, marketType: Number(existing.marketType), challengePeriod: existing.challengePeriod });
      }
      scannedMarkets = rows;
      return rows;
    };
    for (const proposal of proposals.filter((item) => item.status === "APPROVED" && !item.onchainTxHash && !item.onchainMarketId)) {
      try {
      const closeTime = BigInt(Math.floor(Date.parse(proposal.closesAt) / 1000));
      const rules = JSON.stringify({
        ...proposal.resolutionRule,
        resolvesAt: proposal.resolvesAt,
        description: proposal.resolutionRule.description,
        proposalId: proposal.id,
      });

      // Only proposals with a durable attempt record are scanned on-chain.
      // New proposals skip the historical market scan and go straight to a recorded attempt.
      let attempt = await getLatestMarketPublicationAttempt({
        proposalId: proposal.id,
        chainId: actualChainId,
        managerAddress: manager,
      });
      if (attempt && attempt.status !== "FAILED") {
        let recoveredMarketId: bigint | undefined;
        for (const existing of await scanAllMarkets()) {
          if (existing.question === proposal.question && existing.resolutionRules.includes(proposal.id) && existing.marketType === (proposal.origin === "AUTOMATED" ? 1 : 0)) {
            if (existing.challengePeriod !== CHALLENGE_PERIOD_SECONDS && existing.challengePeriod !== LEGACY_CHALLENGE_PERIOD_SECONDS) {
              throw new Error(`Recovered market ${existing.id} has challenge period ${existing.challengePeriod}; expected exactly ${CHALLENGE_PERIOD_SECONDS}. Manual reconciliation required.`);
            }
            recoveredMarketId = BigInt(existing.id);
            break;
          }
        }
        if (recoveredMarketId !== undefined) {
          const latestBlock = await publicClient.getBlockNumber();
          const created = await findLogInBlockRanges(
            latestBlock,
            (fromBlock, toBlock) => publicClient.getLogs({ address: manager, event: managerAbi[16], fromBlock, toBlock }),
            (log) => log.args.marketId === recoveredMarketId,
          );
          if (!created?.transactionHash) {
            throw new Error(`Market ${recoveredMarketId} exists for proposal ${proposal.id}, but its creation log could not be recovered. Manual reconciliation required.`);
          }
          const stored = await recordOnchainPublication({
            id: proposal.id,
            marketId: String(recoveredMarketId),
            txHash: created.transactionHash,
            managerAddress: manager,
            chainId: actualChainId,
          });
          if (!stored) throw new Error(`Recovered market ${recoveredMarketId} could not be saved to the database.`);
          await updateMarketPublicationAttempt({
            id: attempt.id,
            status: "PUBLISHED",
            transactionHash: created.transactionHash,
            marketId: String(recoveredMarketId),
          });
          console.log(`Recovered publication for proposal ${proposal.id}: market ${recoveredMarketId}`);
          continue;
        }

        if (attempt.transactionHash) {
          const receipt = await publicClient.getTransactionReceipt({ hash: attempt.transactionHash as Hex }).catch(() => undefined);
          if (receipt?.status === "reverted") {
            await updateMarketPublicationAttempt({
              id: attempt.id,
              status: "FAILED",
              failureReason: "Recorded publication transaction reverted on-chain.",
            });
            attempt = undefined;
          } else if (receipt?.status === "success") {
            throw new Error(`Publication transaction ${attempt.transactionHash} succeeded but no matching market was found for proposal ${proposal.id}. Manual reconciliation is required; refusing to submit a duplicate.`);
          } else {
            throw new Error(`Publication attempt ${attempt.id} for proposal ${proposal.id} has no matching market yet. Transaction state is pending or ambiguous; refusing to submit a duplicate.`);
          }
        } else if (isProposalExpiredForNewPublication(proposal.closesAt)) {
          // The wallet never returned a transaction hash and no matching market exists on-chain (the scan
          // above covers every market). The market has now closed, so it must never be published anyway.
          // Close out the attempt instead of failing every run; the expiry guard below then alerts once.
          await updateMarketPublicationAttempt({
            id: attempt.id,
            status: "FAILED",
            failureReason: "No transaction was recorded and the market closed before it could be published. Closed out automatically.",
          });
          attempt = undefined;
        } else {
          throw new Error(`Publication attempt ${attempt.id} for proposal ${proposal.id} has no transaction hash and no matching market. Manual reconciliation is required; refusing to submit a duplicate.`);
        }
      }

      // Reconcile any prior attempt (including a legacy seed) before applying the
      // expiry guard. Expiry must never hide a market that was already broadcast.
      if (isProposalExpiredForNewPublication(proposal.closesAt)) {
        console.warn(`Skipping new publication for expired approved proposal ${proposal.id}; existing attempts were reconciled first.`);
        // Reported once per proposal, in the table sent at the end of the run.
        expiredThisRun.push({ id: String(proposal.id), question: String(proposal.question).replace(/[<>&]/g, "") });
        continue;
      }

      const publicationAttempt = attempt ?? await createMarketPublicationAttempt({
        proposalId: proposal.id,
        chainId: actualChainId,
        managerAddress: manager,
      });
      const publicationArgs = [STABLECOIN_INDEX, proposal.question, rules, proposal.resolutionRule.sourceId, closeTime, CHALLENGE_PERIOD_SECONDS] as const;
      let hash: Hex;
      try {
        hash = proposal.origin === "AUTOMATED"
          ? await walletClient.writeContract({
              address: manager, abi: managerAbi, functionName: "createAutomatedMarket",
              args: publicationArgs,
            })
          : await walletClient.writeContract({
              address: manager, abi: managerAbi, functionName: "createMarket",
              args: publicationArgs,
            });
      } catch (error) {
        await updateMarketPublicationAttempt({
          id: publicationAttempt.id,
          status: "RECONCILIATION_REQUIRED",
          failureReason: error instanceof Error ? error.message : "Wallet submission returned an unknown error; broadcast status is uncertain.",
        });
        throw error;
      }
      await updateMarketPublicationAttempt({
        id: publicationAttempt.id,
        status: "SUBMITTED",
        transactionHash: hash,
      });
      console.log(`Submitted ${proposal.origin === "AUTOMATED" ? "createAutomatedMarket" : "createMarket"} for proposal ${proposal.id}: ${hash}`);
      const receipt = await waitForReceipt(hash);
      if (receipt.status !== "success") {
        await updateMarketPublicationAttempt({
          id: publicationAttempt.id,
          status: "FAILED",
          failureReason: "Publication transaction reverted.",
        });
        throw new Error(`createMarket transaction failed: ${hash}`);
      }
      const events = parseEventLogs({ abi: managerAbi, logs: receipt.logs.filter((log) => getAddress(log.address) === manager), eventName: "MarketCreated", strict: false });
      const created = events.find((event) => event.args.question === proposal.question && event.args.creator && getAddress(event.args.creator) === getAddress(account.address) && event.args.closeTime === closeTime);
      if (!created || created.args.marketId === undefined) throw new Error(`Confirmed transaction did not emit the expected MarketCreated event: ${hash}`);
      const publishedMarket = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [created.args.marketId] });
      const expectedMarketType = proposal.origin === "AUTOMATED" ? 1 : 0;
      if (Number(publishedMarket.marketType) !== expectedMarketType) {
        throw new Error(`Published market ${created.args.marketId} has the wrong market type for proposal ${proposal.id}; manual reconciliation required.`);
      }
      if (publishedMarket.challengePeriod !== CHALLENGE_PERIOD_SECONDS) {
        throw new Error(`Published market ${created.args.marketId} has challenge period ${publishedMarket.challengePeriod}; expected exactly ${CHALLENGE_PERIOD_SECONDS}. Manual reconciliation required.`);
      }
      const stored = await recordOnchainPublication({ id: proposal.id, marketId: created.args.marketId.toString(), txHash: hash, managerAddress: manager, chainId: actualChainId });
      if (!stored) throw new Error(`On-chain market ${created.args.marketId} exists but could not be saved to the database. Reconciliation is required.`);
      await updateMarketPublicationAttempt({
        id: publicationAttempt.id,
        status: "PUBLISHED",
        transactionHash: hash,
        marketId: created.args.marketId.toString(),
      });
      console.log(`Published approved proposal ${proposal.id} as market ${created.args.marketId}: ${EXPLORER}/tx/${hash}`);
      publishedThisRun.push({
        marketId: created.args.marketId.toString(),
        question: proposal.question.replace(/[<>&]/g, ""),
        closesAtMs: Number(closeTime) * 1000,
      });
      } catch (error) {
        publicationFailures++;
        console.error(`Publication for proposal ${proposal.id} needs attention; continuing so other markets can still be settled:`, error instanceof Error ? error.message : "Unknown error");
      }
    }

    // Settlement automation never chooses an outcome. The 2-of-3 human validator
    // consensus and the contract's challenge window remain authoritative.
    marketCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "marketCount" });
    const currentCount = Number(marketCount);
    const now = BigInt(Math.floor(Date.now() / 1000));
    let payoutBatchesProcessed = 0;
    const scanIds = buildMarketScanIds(currentCount, Number(workerState.rows[0]?.next_market_id ?? 1), MAX_MARKETS_PER_RUN);
    const orderedMarketIds = orderMarketIdsFromCursor(scanIds, nextPayoutMarketId, currentCount);
    for (const id of orderedMarketIds) {
      // The action being tried, so a failure can be announced to the group.
      let attempt: CouldNotItem | null = null;
      try {
        const market = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [BigInt(id)] });
      // Validators must reach consensus within the challenge period after close. Remind the group
      // one hour before the vote-by time (once per market), once the API recommendation is ready.
      if (market.status === 1) {
        const voteBy = voteByMs(Number(market.closeTime) * 1000, Number(market.challengePeriod) * 1000);
        if (Date.now() >= voteBy - REMINDER_LEAD_MS && Date.now() < voteBy && await hasRecommendation(market.resolutionRules)) {
          reminderRows.push({ marketId: String(id), question: market.question.replace(/[<>&]/g, ""), voteByMs: voteBy });
        }
      }
      if (isMarketClosable(market.status, market.closeTime, now)) {
        attempt = { action: "close", marketId: String(id), question: market.question.replace(/[<>&]/g, "") };
        const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: "closeMarket", args: [BigInt(id)] });
        const receipt = await waitForReceipt(hash);
        if (receipt.status === "success") {
          console.log(`Closed expired market ${id}: ${EXPLORER}/tx/${hash}`);
          closedThisRun.push({ marketId: attempt.marketId, question: attempt.question });
        } else {
          console.error(`closeMarket failed for market ${id}: ${hash}`);
          couldNotThisRun.push(attempt);
        }
        attempt = null;
      } else if (isUnresolvedRefundDue(market.status, market.closeTime, market.challengePeriod, now)) {
        const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: "refundTimedOutMarket", args: [BigInt(id)] });
        const receipt = await waitForReceipt(hash);
        if (receipt.status === "success") {
          console.log(`Marked unresolved market ${id} refundable after its timeout: ${EXPLORER}/tx/${hash}`);
          refundableThisRun.push({ marketId: String(id), question: market.question.replace(/[<>&]/g, "") });
        }
        else console.error(`refundTimedOutMarket failed for market ${id}: ${hash}`);
      } else if (isMarketFinalizable(market.status, market.resolvedAt, market.challengePeriod, now)) {
        attempt = { action: "finalize", marketId: String(id), question: market.question.replace(/[<>&]/g, "") };
        const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: "finalizeMarket", args: [BigInt(id)] });
        const receipt = await waitForReceipt(hash);
        if (receipt.status === "success") {
          await database.query(`INSERT INTO market_lifecycle_transactions (chain_id, manager_address, market_id, transaction_type, transaction_hash) VALUES (${NETWORK.chainId}, lower($1), $2, $3, lower($4)) ON CONFLICT (transaction_hash) DO NOTHING`, [manager, String(id), "FINALIZATION", hash]);
          console.log(`Finalized validator-resolved market ${id}: ${EXPLORER}/tx/${hash}`);
          finalizedThisRun.push({ marketId: String(id), question: market.question.replace(/[<>&]/g, ""), outcome: outcomeLabel(Number(market.outcome)) });
        }
        else {
          console.error(`finalizeMarket failed for market ${id}: ${hash}`);
          couldNotThisRun.push(attempt);
        }
        attempt = null;
      } else if (isDisputeRefundDue(market.status, market.resolvedAt, DISPUTE_RESOLUTION_TIMEOUT_SECONDS, now)) {
        const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: "refundDisputedTimeout", args: [BigInt(id)] });
        const receipt = await waitForReceipt(hash);
        if (receipt.status === "success") console.log(`Marked unresolved arbitration market ${id} refundable after timeout: ${EXPLORER}/tx/${hash}`);
        else console.error(`refundDisputedTimeout failed for market ${id}: ${hash}`);
      } else if (canProcessPayoutBatch(market.status, payoutBatchesProcessed, MAX_PAYOUT_BATCHES_PER_RUN)) {
        const participantCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "participantCountByMarket", args: [BigInt(id)] });
        const claimCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "claimCountByMarket", args: [BigInt(id)] });
        if (participantCount === 0n || claimCount >= participantCount) {
          await database.query("DELETE FROM market_lifecycle_payout_progress WHERE market_id = $1", [String(id)]);
          continue;
        }

        await database.query(
          "INSERT INTO market_lifecycle_payout_progress (market_id, next_index) VALUES ($1, 0) ON CONFLICT (market_id) DO NOTHING",
          [String(id)],
        );
        const progress = await database.query<{ next_index: number }>(
          "SELECT next_index FROM market_lifecycle_payout_progress WHERE market_id = $1",
          [String(id)],
        );
        const startIndex = normalizePayoutStartIndex(Number(participantCount), Number(progress.rows[0]?.next_index ?? 0));
        if (startIndex === 0 && Number(progress.rows[0]?.next_index ?? 0) !== 0) {
          await database.query(
            "UPDATE market_lifecycle_payout_progress SET next_index = 0, updated_at = NOW() WHERE market_id = $1",
            [String(id)],
          );
        }
        const batchSize = BigInt(getPayoutBatchSize(Number(participantCount), startIndex, Number(PAYOUT_BATCH_SIZE)));
        const hash = await walletClient.writeContract({
          address: manager,
          abi: managerAbi,
          functionName: "distributePayouts",
          args: [BigInt(id), BigInt(startIndex), batchSize],
        });
        const receipt = await waitForReceipt(hash);
        if (receipt.status !== "success") throw new Error(`distributePayouts failed for market ${id}: ${hash}`);
        await database.query(`INSERT INTO market_lifecycle_transactions (chain_id, manager_address, market_id, transaction_type, transaction_hash) VALUES (${NETWORK.chainId}, lower($1), $2, $3, lower($4)) ON CONFLICT (transaction_hash) DO NOTHING`, [manager, String(id), "PAYOUT", hash]);
        await database.query(
          "UPDATE market_lifecycle_payout_progress SET next_index = $2, updated_at = NOW() WHERE market_id = $1",
          [String(id), startIndex + Number(batchSize)],
        );
        payoutBatchesProcessed++;
        nextPayoutMarketId = nextMarketCursor(id, currentCount);
        await database.query(
          "UPDATE market_lifecycle_worker_state SET next_payout_market_id = $2, updated_at = NOW() WHERE worker_key = $1",
          [WORKER_KEY, nextPayoutMarketId],
        );
        console.log(`Processed payout batch for market ${id} (participants ${startIndex}-${startIndex + Number(batchSize) - 1}): ${EXPLORER}/tx/${hash}`);
        }
      } catch (error) {
        if (attempt) couldNotThisRun.push(attempt);
        console.error(`Lifecycle processing failed for market ${id}; continuing with the next market:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
    if (scanIds.length > 0) {
      const nextMarketId = nextMarketCursor(scanIds[scanIds.length - 1], currentCount);
      await database.query(
        "UPDATE market_lifecycle_worker_state SET next_market_id = $2, updated_at = NOW() WHERE worker_key = $1",
        [WORKER_KEY, nextMarketId],
      );
    }

    // One table per kind of event. Each market is announced at most once, and a failed send is retried next run.
    // A failed alert must never affect settlement.
    try {
      await sendDigestOnce(publishedThisRun, (item) => `published:${item.marketId}`, buildPublishedDigest);
      await sendDigestOnce(finalizedThisRun, (item) => `finalized:${item.marketId}`, buildFinalizedDigest);
      await sendDigestOnce(refundableThisRun, (item) => `refundable:${item.marketId}`, buildRefundableDigest);
      await sendDigestOnce(closedThisRun, (item) => `closed:${item.marketId}`, buildClosedDigest);
      await sendDigestOnce(couldNotThisRun.filter((item) => item.action === "close"), (item) => `could-not-close:${item.marketId}`, buildCouldNotDigest);
      await sendDigestOnce(couldNotThisRun.filter((item) => item.action === "finalize"), (item) => `could-not-finalize:${item.marketId}`, buildCouldNotDigest);
      await sendDigestOnce(expiredThisRun, (item) => `expired-unpublished:${item.id}`, buildExpiredDigest);
      await sendDigestOnce(reminderRows, (item) => `reminder:${item.marketId}`, buildVoteReminder);
    } catch (error) {
      console.error("Could not send lifecycle digests:", error instanceof Error ? error.message : "Unknown error");
    }

    // Close proposals whose change request was not answered in time, refunding any escrowed fee.
    // This must never stop settlement, so every failure is contained here.
    try {
      const expiry = await processExpiredChangeRequests({ publicClient, walletClient, account: account.address });
      if (expiry.closedFree + expiry.refunded + expiry.skipped + expiry.failed > 0) {
        console.log(`Expired change requests: ${expiry.closedFree} closed, ${expiry.refunded} refunded, ${expiry.skipped} left for a reviewer, ${expiry.failed} failed.`);
      }
      if (expiry.closedFree + expiry.refunded > 0) {
        await notifyOnce(`change-expiry:${Date.now()}`, buildChangeExpiryMessage(expiry.closedFree, expiry.refunded));
      }
      if (expiry.failed > 0) {
        await notifyOnce(`change-expiry-failed:${Math.floor(Date.now() / 3_600_000)}`, `⚠️ ${expiry.failed} expired proposal ${expiry.failed === 1 ? "request" : "requests"} could not be closed automatically. Owner: please check the proposals list.`);
      }
    } catch (error) {
      console.error("Could not process expired proposal change requests:", error instanceof Error ? error.message : "Unknown error");
    }

    // Fail the run only after settlement has finished, so GitHub Actions alerts you
    // about the stuck proposal without ever blocking other markets.
    if (publicationFailures > 0) {
      console.error(`${publicationFailures} approved proposal(s) could not be published and need manual review. Settlement of other markets still ran.`);
      // At most one alert per hour, however often the worker runs.
      await notifyOnce(`publication-failure:${Math.floor(Date.now() / 3_600_000)}`, buildPublicationFailureMessage(publicationFailures));
      process.exitCode = 1;
    }
  } finally {
    await lockClient.query("SELECT pg_advisory_unlock($1)", [LIFECYCLE_LOCK_KEY]).catch(() => undefined);
    lockClient.release();
    await database.end();
  }
}

main().catch((error) => {
  console.error("Asset Oracle lifecycle automation stopped:", error instanceof Error ? error.message : "Unknown error");
  process.exitCode = 1;
});
