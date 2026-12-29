import { loadCurrentTemplateKeys, matchesCurrentTemplate } from "../services/currentTemplates.js";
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
import { runV6Keeper } from "../services/v6Keeper.js";
import { database } from "../config/database.js";
import { isValidatorDecidedSource } from "../services/validatorDecided.js";
import {
  CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS,
} from "../config/assetOracle.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { loadFeeTokenDecimals } from "../services/feeToken.js";
import { createMarketPublicationAttempt, getLatestMarketPublicationAttempt, initializeMarketStore, listMarketProposals, listAutomatedMarketProposals, recordOnchainPublication, moveUnstakedOpenMarkets, privatizeUnpublishedAutomated, updateMarketPublicationAttempt } from "../services/marketStore.js";
import { clearFirstSeen, firstSeenMs, notifyOnce } from "../services/telegramNotifier.js";

/** A market that cannot be published is only reported once it has kept failing this long (the bot retries every minute). */
const PUBLISH_ALERT_AFTER_MS = 30 * 60_000;
import { processExpiredChangeRequests } from "../services/proposalChangeExpiry.js";
import { minLeadMinutes, regionalAutoApprovalEnabled, runRegionalCreatorReview } from "../services/regionalCreatorReview.js";
import { hasOpenProposalWithQuestion, listBotReviewProposals, markBotCheckPassed, rejectBotReviewProposal } from "../services/marketStore.js";
import { regionalCreatorProposalSchema } from "../services/marketValidation.js";
import { activeValidatorAddresses } from "../services/adminAuth.js";
import { syncReclaimedProposalFees } from "../services/reclaimedProposalFees.js";
import { retentionDays, runChainCopyRetention, runRetention } from "../services/dataRetention.js";
import { removeSettledMarkets, settledRetentionDays } from "../services/settledMarketRemoval.js";
import { runGasCheck } from "../services/opsMonitor.js";
import { onchainRules } from "../services/onchainRules.js";
import { runFeeCreatorWatch } from "../services/feeCreatorWatch.js";
import { runWeeklyGas } from "../services/weeklyGas.js";
import { adminCard } from "../services/adminMessages.js";
import { ownerOnlyProposalNotes } from "../services/influenceableMarkets.js";
import { lagosNow, reportUnsettledMarkets, sendDailySummary } from "../services/opsReports.js";
import { runEngagementJobs } from "../services/engagementJobs.js";
import { deleteExpiredShareCards } from "../services/shareCards.js";
import { oddsHistoryEnabled, oddsSlot, recordOddsSnapshots } from "../services/crowdOdds.js";
import { notifyStakers, type MarketEvent } from "../services/personalMarketAlerts.js";
import { buildPublicationFailureMessage, outcomeLabel } from "../services/notificationMessages.js";
import {
  REMINDER_LEAD_MS,
  buildExpiredDigest,
  buildResultMismatchDigest,
  onchainResultMismatch,
  buildVoteReminder,
  voteByMs,
  type ExpiredItem,
  type FinalizedItem,
  type PublishedItem,
  type RefundableItem,
  type ResultMismatchItem,
  type VoteReminderItem,
  ownerTagLine,
} from "../services/botDigests.js";
import { buildCouldNotDigest, type ClosedItem, type CouldNotItem } from "../services/lifecycleAlerts.js";
import { approvalItemsFromProposals, listCandidateApprovalItems, sendApprovalAlerts, sendDigestOnce } from "../services/botAlerts.js";
import { sendDisputeAlerts, type DisputeWatchItem } from "../services/disputeAlerts.js";
import { pendingSeatChanges, sendSeatChangeAlerts } from "../services/seatChangeAlerts.js";
import { sendLargeStakeAlerts } from "../services/largeStakeAlerts.js";
import { sendPendingValidatorPositionAlerts } from "../services/pendingValidatorPositionAlerts.js";
import { getResolutionRecommendation } from "../services/marketResolutionVerification.js";
import { SPORTS_CHALLENGE_PERIOD_SECONDS, challengePeriodSecondsFor, isAcceptedChallengePeriod } from "../services/publicationVerification.js";

const FEE_TOKEN = NETWORK.feeToken.address as Address;
const STABLECOIN_INDEX = NETWORK.feeToken.stablecoinIndex;
const EXPLORER = process.env.ASSET_CHAIN_EXPLORER_URL || NETWORK.explorerUrl;
const WORKER_KEY = NETWORK.workerKey;
// With several mainnet chains on one bot service, each chain runs this worker as its own job (botSchedule.ts).
const SCOPE = lifecycleChainScope(EVM_CHAINS, NETWORK);
// How long validators have to vote after close, and the dispute window after a result. New markets use
// 3 hours; markets published in the short 1-hour trial (3600) are still accepted when a market is recovered.
// Keep in sync with publicationVerification.ts and the frontend publisher.
const CHALLENGE_PERIOD_SECONDS = 10800n;
/** Sports markets: 4 hours, see SPORTS_CHALLENGE_PERIOD_SECONDS. */
const SPORTS_CHALLENGE_PERIOD_SECONDS_BIG = BigInt(SPORTS_CHALLENGE_PERIOD_SECONDS);
const LEGACY_CHALLENGE_PERIOD_SECONDS = 3600n;
const MAX_MARKETS_PER_RUN = 500;
const MAX_PAYOUT_BATCHES_PER_RUN = 10;
const PAYOUT_BATCH_SIZE = 50n;
const DISPUTE_RESOLUTION_TIMEOUT_SECONDS = 7n * 24n * 60n * 60n;
// Largest batch the contract accepts for closeMarkets / finalizeMarkets.
const MAX_BATCH = 50;
// Send credited fees on once they reach this many whole tokens, at most once an hour.
const FEE_SWEEP_MIN_WHOLE_TOKENS = BigInt(Math.max(1, Math.trunc(Number(process.env.BOT_FEE_SWEEP_MIN_TOKENS || "1"))));
// One lock per network: testnet keeps its historical key (42421001), mainnet gets its own, so a
// testnet run can never block mainnet settlement when both share one database.
const LIFECYCLE_LOCK_KEY = NETWORK.chainId * 1000 + 1;
import { batchGasLimit, buildMarketScanIds, cursorAfterScan, marketScanBudgetMs, orderMarketIdsFromCursor, nextMarketCursor, scanStopId, withOverdueFirst } from "./marketLifecycleScheduling.js";
import { findLogInBlockRanges } from "./marketLifecycleLogRecovery.js";
import { isNotFoundError, readAllInBatches, recordedPublicationAction, type RecordedTransactionState } from "./publicationReconcile.js";
import {
  canProcessPayoutBatch,
  getPayoutBatchSize,
  canProcessRefundBatch,
  isDisputeRefundDue,
  isMarketClosable,
  isMarketFinalizable,
  isUnresolvedRefundDue,
  normalizePayoutStartIndex,
  isProposalExpiredForNewPublication,
  v5ClosedMarketAction,
  VERIFY_STATUS,
  VERIFY_VOTING_PERIOD_SECONDS,
  VERIFY_DISPUTE_TIMEOUT_SECONDS,
} from "./marketLifecyclePolicy.js";
import { botAutomationEnabled, botAutomationStatus } from "./automationSwitch.js";
import { initializeMarketLifecycleProgressStore } from "./marketLifecycleProgressStore.js";
import { lifecycleChainScope, proposalsToPublish } from "./lifecycleChainScope.js";
import { EVM_CHAINS } from "../config/chainRegistry.js";
import { listChainPublishedProposalIds, recordMarketChainPublication } from "../services/marketChainPublicationStore.js";
import { ensureSchema, schemaVersionOf } from "../services/schemaSetup.js";
import { autoApprovalEnabled } from "../services/marketAutoApproval.js";
import { finishGeneratedApprovals } from "./finishGeneratedApprovals.js";

const chain = defineChain({
  id: NETWORK.chainId,
  name: NETWORK.chainName,
  nativeCurrency: { name: "RWA", symbol: "RWA", decimals: 18 },
  rpcUrls: { default: { http: [getRpcUrl()] } },
  blockExplorers: { default: { name: `${NETWORK.chainName} Explorer`, url: EXPLORER } },
  testnet: NETWORK.name === "testnet",
});

/** True when the API recommendation for this market is ready, so validators have something to vote on. */
/**
 * The outcome the prepared evidence points to for a published market, or null when the market has
 * no proposal ID or no recommendation yet.
 */
async function evidenceOutcome(resolutionRules: string): Promise<"YES" | "NO" | null> {
  try {
    const proposalId = (JSON.parse(resolutionRules) as { proposalId?: unknown }).proposalId;
    if (typeof proposalId !== "string") return null;
    return (await getResolutionRecommendation(proposalId, NETWORK.chainId, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS))?.proposedOutcome ?? null;
  } catch {
    return null;
  }
}

async function hasRecommendation(resolutionRules: string): Promise<boolean> {
  try {
    const proposalId = (JSON.parse(resolutionRules) as { proposalId?: unknown }).proposalId;
    if (typeof proposalId !== "string") return true;
    if ((await getResolutionRecommendation(proposalId, NETWORK.chainId, CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS)) !== null) return true;
    // Validator-decided markets never get a prepared result, but they are under Review & vote all the same.
    const source = await database.query<{ source: string | null }>(
      `SELECT "resolutionRule"->>'sourceId' AS source FROM market_proposals WHERE id::text = $1`,
      [proposalId],
    );
    return isValidatorDecidedSource(source.rows[0]?.source);
  } catch {
    // If we cannot tell, a reminder is safer than silence.
    return true;
  }
}

// How far back, and how many, overdue markets are read first each run. Older ones are left to the loop, which reaches
// every market within about an hour.
const OVERDUE_LOOKBACK_HOURS = 3;
const OVERDUE_MAX_PER_RUN = 50;

/** This chain's markets whose close time passed in the last few hours, oldest first. Empty if the database can't say. */
async function overdueMarketIds(manager: string): Promise<number[]> {
  try {
    const result = await database.query<{ market_id: string }>(
      `SELECT onchain_market_id::text AS market_id FROM market_proposals
        WHERE onchain_chain_id = $1 AND lower(onchain_manager_address) = lower($2) AND onchain_market_id IS NOT NULL
          AND "closesAt" <= NOW() AND "closesAt" > NOW() - make_interval(hours => $3)
        ORDER BY "closesAt" ASC LIMIT $4`,
      [NETWORK.chainId, manager, OVERDUE_LOOKBACK_HOURS, OVERDUE_MAX_PER_RUN],
    );
    return result.rows.map((row) => Number(row.market_id)).filter((id) => Number.isSafeInteger(id) && id > 0);
  } catch (error) {
    console.warn("Could not list overdue markets; the loop will reach them:", error instanceof Error ? error.message : "unknown error");
    return [];
  }
}

const creatorFeeAbi = [
  { type: "function", name: "CREATOR_SHARE_OF_TRADING_FEE_BPS", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "feeCreatorByMarket", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "setFeeCreator", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }, { name: "creator", type: "address" }], outputs: [] },
] as const;

/** Markets V6 only (older contracts have no creator share): name the proposer as the market's fee creator. */
type BotClients = {
  publicClient: { readContract: (args: never) => Promise<unknown>; waitForTransactionReceipt: (args: { hash: Hex }) => Promise<unknown> };
  walletClient: { writeContract: (args: never) => Promise<Hex> };
};

async function setCreatorFeeRecipient({ publicClient, walletClient }: BotClients, manager: Address, marketId: bigint, creator: Address): Promise<void> {
  const read = publicClient.readContract as unknown as (args: object) => Promise<unknown>;
  const supported = await read({ address: manager, abi: creatorFeeAbi, functionName: "CREATOR_SHARE_OF_TRADING_FEE_BPS" }).then(() => true).catch(() => false);
  if (!supported) return;
  const current = await read({ address: manager, abi: creatorFeeAbi, functionName: "feeCreatorByMarket", args: [marketId] });
  if (current !== "0x0000000000000000000000000000000000000000") return;
  const write = walletClient.writeContract as unknown as (args: object) => Promise<Hex>;
  const hash = await write({ address: manager, abi: creatorFeeAbi, functionName: "setFeeCreator", args: [marketId, creator] });
  await publicClient.waitForTransactionReceipt({ hash });
  console.log(`Market ${marketId}: creator ${creator} gets 20% of its trading fee (${hash}).`);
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
  // Keep new entries last: earlier entries are referenced by index (for example managerAbi[16]).
  // Version 3: batches, and sending credited fees on to their owners.
  { type: "function", name: "closeMarkets", stateMutability: "nonpayable", inputs: [{ name: "marketIds", type: "uint256[]" }], outputs: [] },
  { type: "function", name: "finalizeMarkets", stateMutability: "nonpayable", inputs: [{ name: "marketIds", type: "uint256[]" }], outputs: [] },
  // Version 5: results come from Asset Oracle Verify.
  { type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "verifyQuestionId", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "withdrawFor", stateMutability: "nonpayable", inputs: [{ name: "account", type: "address" }, { name: "token", type: "address" }], outputs: [] },
  { type: "function", name: "withdrawable", stateMutability: "view", inputs: [{ name: "account", type: "address" }, { name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "treasury", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "validatorRewardPool", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  // Version 4: refunds sent in batches; held trading fees (also used to detect version 4).
  { type: "function", name: "distributeRefunds", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }, { name: "startIndex", type: "uint256" }, { name: "batchSize", type: "uint256" }], outputs: [] },
  { type: "function", name: "heldTradingFeeByMarket", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ type: "uint256" }] },
  // Paused contracts take no new markets (claims, closing and payouts still work).
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
] as const;

/** SolidityScan review S1: whether a wallet holds a position in a market (V5 and V6, the call Verify makes). */
const hasPositionAbi = [
  { type: "function", name: "hasPosition", stateMutability: "view", inputs: [{ name: "marketId", type: "uint256" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

/** Asset Oracle Verify (version 5 markets only): the bot reads each question and closes voting after 48 hours. */
/** Deep audit D6: the Verify seat getters, to see an announced seat replacement. */
const verifySeatAbi = [
  { type: "function", name: "validators", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "pendingValidator", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ type: "address" }] },
  { type: "function", name: "pendingValidatorEffectiveAt", stateMutability: "view", inputs: [{ name: "", type: "uint256" }], outputs: [{ type: "uint64" }] },
] as const;

const verifyAbi = [
  {
    type: "function", name: "getQuestion", stateMutability: "view", inputs: [{ name: "questionId", type: "uint256" }],
    outputs: [{
      type: "tuple",
      components: [
        { name: "requester", type: "address" }, { name: "ref", type: "uint256" }, { name: "challengePeriod", type: "uint64" },
        { name: "askedAt", type: "uint64" }, { name: "proposedAt", type: "uint64" }, { name: "disputeFiledAt", type: "uint64" },
        { name: "finalizedAt", type: "uint64" }, { name: "status", type: "uint8" }, { name: "outcome", type: "uint8" },
        { name: "decidedBy", type: "uint8" }, { name: "disputed", type: "bool" }, { name: "challengedOutcome", type: "uint8" },
        { name: "evidenceHash", type: "bytes32" }, { name: "disputeEvidenceHash", type: "bytes32" },
      ],
    }],
  },
  { type: "function", name: "expireVoting", stateMutability: "nonpayable", inputs: [{ name: "questionId", type: "uint256" }], outputs: [] },
] as const;

function requiredPrivateKey(): Hex {
  const raw = process.env.AUTOMATION_PRIVATE_KEY?.trim();
  if (!raw || !/^0x[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error("AUTOMATION_PRIVATE_KEY must be a dedicated 32-byte private key. No chain transactions were submitted.");
  }
  return raw as Hex;
}

/** A failure reason short enough for a Telegram line: ids and hashes removed so equal causes group together. */
function shortReason(message: string): string {
  return message
    .replace(/0x[0-9a-fA-F]{8,}/g, "0x…")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "…")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
}

async function main(): Promise<void> {
  if (!botAutomationEnabled(process.env, NETWORK.name)) {
    console.log(`${botAutomationStatus(process.env, NETWORK.name)} No transaction was submitted.`);
    return;
  }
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
  if (!roster) throw new Error("Markets V5 validator roster is not configured; automation stopped.");
  if (activeValidatorAddresses().length !== 5) throw new Error("Exactly five VERIFY_VALIDATOR_ADDRESSES are required; legacy validator fallback is disabled.");
  const verifyAddress = await publicClient
    .readContract({ address: manager, abi: managerAbi, functionName: "verify" })
    .then((value) => getAddress(value), () => null);
  if (!verifyAddress) throw new Error("Markets V5 must point to Asset Oracle Verify. Legacy market-validator settlement is disabled.");
  const verifyCode = await publicClient.getBytecode({ address: verifyAddress });
  if (!verifyCode || verifyCode === "0x") throw new Error("Market manager points at an address with no Verify contract; automation stopped.");
  console.log(`Markets V5 settlement uses Asset Oracle Verify at ${verifyAddress}.`);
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
    // Table setup runs only when its code changed (see services/schemaSetup.ts): this worker starts every minute, and
    // repeating the ALTER TABLEs each time locked the markets table and made the website wait.
    await ensureSchema(
      `lifecycle-progress:${NETWORK.chainId}:${manager.toLowerCase()}`,
      () => initializeMarketLifecycleProgressStore(lockClient, NETWORK.chainId, manager),
      schemaVersionOf(initializeMarketLifecycleProgressStore),
    );
    await initializeMarketStore();
    if (NETWORK.name === "testnet") {
      // Test USDC switch (7 Dec 2026): open markets on the old contract with no stakes are published again here.
      const move = await moveUnstakedOpenMarkets({
        chainId: actualChainId,
        managerAddress: manager,
        hasStakes: async (oldManager, marketId) => {
          const market = await publicClient.readContract({ address: getAddress(oldManager), abi: managerAbi, functionName: "getMarket", args: [BigInt(marketId)] });
          return market.totalStaked > 0n;
        },
      });
      if (move.moved + move.kept > 0) {
        console.warn(`Moved ${move.moved} open market(s) with no stakes from the old contract to this one; kept ${move.kept} that have stakes.`);
      }
      const unhidden = await privatizeUnpublishedAutomated();
      if (unhidden > 0) console.warn(`Queued ${unhidden} moved market(s) for publishing on this contract.`);
    }
    await ensureSchema("lifecycle-transactions", createLifecycleTransactionTables);

    // Once a day: delete old working records (testnet: after 15 days) and settled markets (30 days) so the database stays small.
    // Shared, chain-agnostic housekeeping runs only in the default chain's job (SCOPE.primary).
    if (SCOPE.primary) try {
      const days = retentionDays(process.env, NETWORK.name);
      const dayKey = `retention:${new Date().toISOString().slice(0, 10)}`;
      const claimed = await database.query("INSERT INTO bot_periodic_tasks (task_key) VALUES ($1) ON CONFLICT (task_key) DO NOTHING", [dayKey]);
      if (claimed.rowCount === 1) {
        // Share cards always go after 10 days, on every network, whatever DB_RETENTION_DAYS says.
        const cards = await deleteExpiredShareCards().catch(() => 0);
        const deleted = days > 0 ? await runRetention(days) : {};
        // The Asset Chain copy always goes after 10 days, on every network, whatever DB_RETENTION_DAYS says.
        const chainCopy = await runChainCopyRetention().catch((error) => {
          console.warn("Asset Chain copy clean-up skipped:", error instanceof Error ? error.message : "Unknown error");
          return {};
        });
        // Settled markets leave the site 30 days after they are decided (both networks; a summary is kept).
        const settledDays = settledRetentionDays();
        const settled = await removeSettledMarkets(settledDays).catch((error) => {
          console.warn("Settled-market removal skipped:", error instanceof Error ? error.message : "Unknown error");
          return 0;
        });
        console.log(`Clean-up: ${cards} expired share cards; ${settled} settled market(s) older than ${settledDays} days removed; Asset Chain copy older than 10 days: ${JSON.stringify(chainCopy)}${days > 0 ? `; older than ${days} days: ${JSON.stringify(deleted)}` : ""}`);
        await database.query("DELETE FROM bot_periodic_tasks WHERE task_key LIKE 'retention:%' AND task_key <> $1", [dayKey]);
      }
    } catch (error) {
      console.log("Clean-up skipped:", error instanceof Error ? error.message : "Unknown error");
    }

    // Once an hour: every operating wallet's gas (balance history, the scheduled gas from the top-up wallet) and
    // markets that should have settled a day ago but have not. Once a day: the owner's summary.
    if (SCOPE.primary) try {
      const opsKey = `ops:${new Date().toISOString().slice(0, 13)}`;
      const claimedOps = await database.query("INSERT INTO bot_periodic_tasks (task_key) VALUES ($1) ON CONFLICT (task_key) DO NOTHING", [opsKey]);
      if (claimedOps.rowCount === 1) {
        const gas = await runGasCheck();
        // Monthly gas from the top-up wallet: the 3rd of each month, mainnet only (nothing other days).
        const weekly = await runWeeklyGas();
        const overdue = await reportUnsettledMarkets();
        console.log(`Ops check: ${gas.recorded} wallet balance(s) recorded, ${weekly.sent} scheduled gas send(s) on ${weekly.chains} chain(s), ${overdue} overdue market(s) reported.`);
        await database.query("DELETE FROM bot_periodic_tasks WHERE task_key LIKE 'ops:%' AND task_key <> $1", [opsKey]);
      }
      const clock = lagosNow(Date.now());
      const summaryHour = Math.min(23, Math.max(0, Math.trunc(Number(process.env.OWNER_SUMMARY_HOUR_LAGOS ?? "21")) || 21));
      if (clock.hour >= summaryHour && process.env.OWNER_DAILY_SUMMARY !== "false") {
        const summaryKey = `summary:${clock.date}`;
        const claimedSummary = await database.query("INSERT INTO bot_periodic_tasks (task_key) VALUES ($1) ON CONFLICT (task_key) DO NOTHING", [summaryKey]);
        if (claimedSummary.rowCount === 1) {
          await sendDailySummary();
          await database.query("DELETE FROM bot_periodic_tasks WHERE task_key LIKE 'summary:%' AND task_key <> $1", [summaryKey]);
        }
      }
    } catch (error) {
      console.log("Ops check skipped:", error instanceof Error ? error.message : "Unknown error");
    }
    // Milestone 5: main channel and team group posts, competition winners, watchlist alerts and the Mini App button (never throws).
    if (SCOPE.primary) await runEngagementJobs(Date.now(), { decimals: feeTokenDecimals, symbol: NETWORK.feeToken.symbol });

    // Every 10 minutes (mainnet): record the crowd's odds on every open market, for the market chart and the
    // developer API's odds history.
    if (SCOPE.primary && oddsHistoryEnabled()) {
      try {
        const hourKey = `odds:${oddsSlot(Date.now()).toISOString().slice(0, 16)}`;
        const claimed = await database.query("INSERT INTO bot_periodic_tasks (task_key) VALUES ($1) ON CONFLICT (task_key) DO NOTHING", [hourKey]);
        if (claimed.rowCount === 1) {
          const recorded = await recordOddsSnapshots();
          if (recorded > 0) console.log(`Crowd odds: recorded ${recorded} open market(s).`);
          await database.query("DELETE FROM bot_periodic_tasks WHERE task_key LIKE 'odds:%' AND task_key <> $1", [hourKey]);
        }
      } catch (error) {
        console.log("Crowd odds snapshot skipped:", error instanceof Error ? error.message : "Unknown error");
      }
    }

    // Refund and payout progress tables are initialized with chain + manager scoped keys above.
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
    // Regional creator proposals: the bot pre-checks them here (rejecting any that fail, with the reason). Those that
    // pass wait for the owner wallet's approval; the bot never approves them. A failure here never stops settlement.
    if (SCOPE.primary && regionalAutoApprovalEnabled()) {
      try {
        const regional = await runRegionalCreatorReview({
          listPending: () => listBotReviewProposals(50),
          validate: (proposal) => {
            const parsed = regionalCreatorProposalSchema.safeParse(proposal);
            return parsed.success ? null : (parsed.error.issues[0]?.message ?? "it fails the current market rules.");
          },
          // No wallet may propose free Regional markets any more: any still waiting are rejected.
          isCreator: () => false,
          isDuplicate: (proposal) => hasOpenProposalWithQuestion(proposal.question, proposal.id),
          pass: (id) => markBotCheckPassed(id),
          reject: (id, note) => rejectBotReviewProposal(id, note),
          notifyOwner: async (key, text) => { await notifyOnce(key, text, "admin"); },
          minLeadMinutes: minLeadMinutes(),
        });
        if (regional.passed + regional.rejected + regional.skipped > 0) {
          console.log(`Regional creator proposals: ${regional.passed} sent to the owner, ${regional.rejected} rejected, ${regional.skipped} already decided.`);
        }
      } catch (error) {
        console.error("Could not review Regional creator proposals:", error instanceof Error ? error.message : "Unknown error");
      }
    }
    // A generator run that stopped part-way (a deploy restarts the bot) leaves generated markets waiting until the next
    // run, and the owner would be asked to review them (28 Dec 2026). The bot finishes those approvals here, within a
    // minute or two, with the generator's checks and alerts, and never while a generator run is going.
    if (SCOPE.primary && autoApprovalEnabled()) {
      try {
        const finished = await finishGeneratedApprovals();
        if (finished) console.log("Finished approvals a stopped generator run left waiting:", finished);
      } catch (error) {
        console.error("Could not finish waiting generated markets:", error instanceof Error ? error.message : "Unknown error");
      }
    }
    const [manualProposals, automatedProposals] = await Promise.all([listMarketProposals({ includeStale: true }), listAutomatedMarketProposals({ includeStale: true })]);
    const proposals = [...manualProposals, ...automatedProposals];
    let marketCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "marketCount" });

    // Tell the market creators about new markets in one table, and remind them an hour before each
    // approve-by time. Only recent, still-open items are included, so old backlog never floods Telegram.
    // A failed alert must never affect publication or settlement. Approval is chain-agnostic: default chain only.
    if (SCOPE.primary) try {
      const candidateItems = await listCandidateApprovalItems().catch(() => []);
      // While the bot approves generated markets itself, only the ones it could not approve reach the owner.
      await sendApprovalAlerts([...approvalItemsFromProposals(automatedProposals), ...candidateItems], Date.now(), { botApproves: autoApprovalEnabled() });
      // Deep audit D5: people's proposals on a number a player can move wait for the owner wallet alone; tell the owner.
      for (const note of ownerOnlyProposalNotes(manualProposals.filter((proposal) => Date.parse(String(proposal.closesAt)) > Date.now()), adminCard)) await notifyOnce(note.key, note.text, "admin");
    } catch (error) {
      console.error("Could not send approval alerts:", error instanceof Error ? error.message : "Unknown error");
    }

    // Publish only proposals already explicitly approved by the admin. The proposal UUID
    // is embedded in resolutionRules so a retry can reconcile an on-chain success safely.
    // A proposal that cannot be published safely is reported and skipped; it must never
    // stop the settlement loop below, which closes, finalizes and pays out other markets.
    let publicationFailures = 0;
    /** Why publications failed this run (short reason → count), for the Telegram alert. */
    const publicationReasons = new Map<string, number>();
    let pendingCheck: Promise<boolean> | null = null;
    /** True when the bot wallet has no transaction waiting (pending nonce equals the mined nonce). Checked once per run. */
    const walletHasNoPendingTransaction = () => pendingCheck ??= Promise.all([
      publicClient.getTransactionCount({ address: account.address, blockTag: "pending" }),
      publicClient.getTransactionCount({ address: account.address, blockTag: "latest" }),
    ]).then(([pending, latest]) => pending === latest).catch(() => false);
    // Collected during this run and announced as one table per kind at the end of the settlement loop.
    const publishedThisRun: PublishedItem[] = [];
    const expiredThisRun: Array<ExpiredItem & { id: string }> = [];
    const finalizedThisRun: Array<FinalizedItem> = [];
    const refundableThisRun: RefundableItem[] = [];
    const closedThisRun: ClosedItem[] = [];
    const couldNotThisRun: CouldNotItem[] = [];
    const reminderRows: VoteReminderItem[] = [];
    const disputeRows: DisputeWatchItem[] = [];
    const mismatchRows: ResultMismatchItem[] = [];
    // Personal Telegram alerts for people who staked and connected Telegram.
    const personalEvents: MarketEvent[] = [];
    const closeQueue: Array<CouldNotItem & { outcome?: number }> = [];
    const finalizeQueue: Array<CouldNotItem & { outcome?: number }> = [];
    // Every on-chain market, read at most once per run and only if a proposal needs reconciling.
    // Previously each stuck proposal re-read every market, so a few stuck proposals multiplied
    // the RPC calls of every run.
    type ScannedMarket = { id: number; question: string; resolutionRules: string; marketType: number; challengePeriod: bigint };
    let scannedMarkets: ScannedMarket[] | null = null;
    const scanAllMarkets = async () => {
      if (scannedMarkets) return scannedMarkets;
      const count = Number(await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "marketCount" }));
      // Twenty reads at a time (27 Dec 2026): one at a time took minutes once testnet passed 2,400 markets.
      const rows: ScannedMarket[] = await readAllInBatches(count, async (id) => {
        const existing = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [BigInt(id)] });
        return { id, question: existing.question, resolutionRules: existing.resolutionRules, marketType: Number(existing.marketType), challengePeriod: existing.challengePeriod };
      });
      scannedMarkets = rows;
      return rows;
    };
    const currentTemplates = loadCurrentTemplateKeys();
    // The owner paused new markets on the contract: approved proposals wait (they are not failures, so no alert),
    // and everything else (closing, results, payouts) still runs.
    const contractPaused = await publicClient
      .readContract({ address: manager, abi: managerAbi, functionName: "paused" })
      .catch(() => false);
    // Several chains: every chain publishes every approved market (each with its own pool), recorded per chain in
    // market_chain_publications. A proposal's legacy onchain_* columns only describe the default chain's market.
    const publishedOnThisChain = SCOPE.multiChain ? await listChainPublishedProposalIds(actualChainId, manager) : null;
    const waitingToPublish = proposalsToPublish(proposals, SCOPE, publishedOnThisChain);
    const recordPublication = async (input: { id: string; marketId: string; txHash: string }): Promise<unknown> => {
      if (!SCOPE.multiChain) {
        return recordOnchainPublication({ ...input, managerAddress: manager, chainId: actualChainId });
      }
      const chainRecord = { proposalId: input.id, chainId: actualChainId, managerAddress: manager, marketId: input.marketId, transactionHash: input.txHash };
      if (!SCOPE.primary) return recordMarketChainPublication(chainRecord);
      const stored = await recordOnchainPublication({ ...input, managerAddress: manager, chainId: actualChainId });
      if (stored) await recordMarketChainPublication(chainRecord);
      return stored;
    };
    if (contractPaused && waitingToPublish.length > 0) {
      console.log(`New markets are paused on the contract; ${waitingToPublish.length} approved proposal(s) wait to be published.`);
    }
    for (const proposal of contractPaused ? [] : waitingToPublish) {
      try {
      const closeTime = BigInt(Math.floor(Date.parse(proposal.closesAt) / 1000));
      // Every rule term except the provider query, which is read from our server (owner, 29 Dec 2026: less gas).
      const rules = onchainRules({ id: String(proposal.id), resolvesAt: proposal.resolvesAt, resolutionRule: proposal.resolutionRule as unknown as Record<string, unknown> & { description?: unknown } });

      // Only proposals with a durable attempt record are scanned on-chain.
      // New proposals skip the historical market scan and go straight to a recorded attempt.
      let attempt = await getLatestMarketPublicationAttempt({
        proposalId: proposal.id,
        chainId: actualChainId,
        managerAddress: manager,
      });
      // An attempt that recorded its transaction is settled from that transaction's receipt first (27 Dec 2026). Only
      // when the receipt cannot name the market does the run fall back to reading every market on the contract.
      if (attempt && attempt.status !== "FAILED" && attempt.transactionHash) {
        const hash = attempt.transactionHash as Hex;
        let receipt: Awaited<ReturnType<typeof publicClient.getTransactionReceipt>> | undefined;
        let receiptState: RecordedTransactionState["receipt"] = "unknown";
        try {
          receipt = await publicClient.getTransactionReceipt({ hash });
          receiptState = receipt.status === "success" ? "success" : "reverted";
        } catch (error) {
          receiptState = isNotFoundError(error, "TransactionReceiptNotFoundError") ? "missing" : "unknown";
        }
        let transactionState: RecordedTransactionState["transaction"] = "unknown";
        if (receiptState === "missing") {
          try {
            await publicClient.getTransaction({ hash });
            transactionState = "known";
          } catch (error) {
            transactionState = isNotFoundError(error, "TransactionNotFoundError") ? "missing" : "unknown";
          }
        }
        const walletIdle = receiptState === "missing" && transactionState === "missing" ? await walletHasNoPendingTransaction() : false;
        const action = recordedPublicationAction({ receipt: receiptState, transaction: transactionState, walletIdle });
        if (action === "recover-from-receipt" && receipt) {
          const events = parseEventLogs({ abi: managerAbi, logs: receipt.logs.filter((log) => getAddress(log.address) === manager), eventName: "MarketCreated", strict: false });
          const created = events.find((event) => event.args.question === proposal.question && event.args.closeTime === closeTime && event.args.creator && getAddress(event.args.creator) === getAddress(account.address));
          if (created?.args.marketId !== undefined) {
            const recovered = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [created.args.marketId] });
            if (!recovered.resolutionRules.includes(proposal.id) || Number(recovered.marketType) !== (proposal.origin === "AUTOMATED" ? 1 : 0)) {
              throw new Error(`Market ${created.args.marketId} from transaction ${hash} does not match proposal ${proposal.id}. Manual reconciliation required.`);
            }
            if (!isAcceptedChallengePeriod(Number(recovered.challengePeriod), closeTime)) {
              throw new Error(`Recovered market ${created.args.marketId} has challenge period ${recovered.challengePeriod}; expected ${CHALLENGE_PERIOD_SECONDS} or ${SPORTS_CHALLENGE_PERIOD_SECONDS_BIG}. Manual reconciliation required.`);
            }
            const stored = await recordPublication({ id: proposal.id, marketId: created.args.marketId.toString(), txHash: hash });
            if (!stored) throw new Error(`Recovered market ${created.args.marketId} could not be saved to the database.`);
            await updateMarketPublicationAttempt({ id: attempt.id, status: "PUBLISHED", transactionHash: hash, marketId: created.args.marketId.toString() });
            console.log(`Recovered publication for proposal ${proposal.id} from its receipt: market ${created.args.marketId}`);
            await clearFirstSeen(SCOPE.key(`publish-failing:${proposal.id}`));
            continue;
          }
          // No matching event in the receipt: fall through to the full scan below.
        } else if (action === "mark-reverted") {
          await updateMarketPublicationAttempt({ id: attempt.id, status: "FAILED", failureReason: "Recorded publication transaction reverted on-chain." });
          attempt = undefined;
        } else if (action === "mark-dropped") {
          await updateMarketPublicationAttempt({
            id: attempt.id,
            status: "FAILED",
            failureReason: "The recorded transaction never confirmed and the node no longer has it; nothing of the bot's is pending. Retried automatically.",
          });
          attempt = undefined;
        } else {
          throw new Error(`Publication attempt ${attempt.id} for proposal ${proposal.id}: transaction ${hash} has not confirmed yet (receipt ${receiptState}, transaction ${transactionState}). Refusing to submit a duplicate.`);
        }
      }
      if (attempt && attempt.status !== "FAILED") {
        let recoveredMarketId: bigint | undefined;
        for (const existing of await scanAllMarkets()) {
          if (existing.question === proposal.question && existing.resolutionRules.includes(proposal.id) && existing.marketType === (proposal.origin === "AUTOMATED" ? 1 : 0)) {
            if (!isAcceptedChallengePeriod(Number(existing.challengePeriod), closeTime)) {
              throw new Error(`Recovered market ${existing.id} has challenge period ${existing.challengePeriod}; expected ${CHALLENGE_PERIOD_SECONDS} or ${SPORTS_CHALLENGE_PERIOD_SECONDS_BIG}. Manual reconciliation required.`);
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
          const stored = await recordPublication({
            id: proposal.id,
            marketId: String(recoveredMarketId),
            txHash: created.transactionHash,
          });
          if (!stored) throw new Error(`Recovered market ${recoveredMarketId} could not be saved to the database.`);
          await updateMarketPublicationAttempt({
            id: attempt.id,
            status: "PUBLISHED",
            transactionHash: created.transactionHash,
            marketId: String(recoveredMarketId),
          });
          console.log(`Recovered publication for proposal ${proposal.id}: market ${recoveredMarketId}`);
          await clearFirstSeen(SCOPE.key(`publish-failing:${proposal.id}`));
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
        } else if (await walletHasNoPendingTransaction()) {
          // No transaction hash, no matching market anywhere on the contract (scanned above), and the bot wallet has
          // nothing waiting in the mempool: nothing was ever sent, so a fresh attempt cannot create a duplicate.
          await updateMarketPublicationAttempt({
            id: attempt.id,
            status: "FAILED",
            failureReason: `Never sent on-chain (no transaction, no market, nothing pending); retried automatically. Earlier reason: ${attempt.failureReason ?? "unknown"}`.slice(0, 1000),
          });
          attempt = undefined;
        } else {
          throw new Error(`Publication attempt ${attempt.id} for proposal ${proposal.id} has no transaction hash and no matching market, and the bot wallet has a transaction pending. Waiting for it before retrying. Earlier reason: ${attempt.failureReason ?? "unknown"}`);
        }
      }

      // Reconcile any prior attempt before applying the
      // expiry guard. Expiry must never hide a market that was already broadcast.
      if (isProposalExpiredForNewPublication(proposal.closesAt)) {
        console.warn(`Skipping new publication for expired approved proposal ${proposal.id}; existing attempts were reconciled first.`);
        // Reported once per proposal, in the table sent at the end of the run.
        expiredThisRun.push({ id: String(proposal.id), question: String(proposal.question).replace(/[<>&]/g, "") });
        continue;
      }

      // A generated market whose market type the owner has removed (old football draw or away-win, NBA away-win,
      // WNT, Shalom, …) is never published, even if it was approved before the change.
      if (proposal.origin === "AUTOMATED" && currentTemplates && !matchesCurrentTemplate(proposal.resolutionRule, currentTemplates)) {
        console.warn(`Not publishing approved proposal ${proposal.id}: its market type (${proposal.resolutionRule.sourceId} ${proposal.resolutionRule.metric}) is no longer in the market list.`);
        continue;
      }

      const publicationAttempt = attempt ?? await createMarketPublicationAttempt({
        proposalId: proposal.id,
        chainId: actualChainId,
        managerAddress: manager,
      });
      // Night rule: a deadline after 22:00 or before 11:00 Lagos time moves to 11:00.
      const challengePeriod = BigInt(challengePeriodSecondsFor(proposal.resolutionRule.sourceId, closeTime));
      const publicationArgs = [STABLECOIN_INDEX, proposal.question, rules, proposal.resolutionRule.sourceId, closeTime, challengePeriod] as const;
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
      if (publishedMarket.challengePeriod !== challengePeriod) {
        throw new Error(`Published market ${created.args.marketId} has challenge period ${publishedMarket.challengePeriod}; expected exactly ${challengePeriod}. Manual reconciliation required.`);
      }
      const stored = await recordPublication({ id: proposal.id, marketId: created.args.marketId.toString(), txHash: hash });
      if (!stored) throw new Error(`On-chain market ${created.args.marketId} exists but could not be saved to the database. Reconciliation is required.`);
      await updateMarketPublicationAttempt({
        id: publicationAttempt.id,
        status: "PUBLISHED",
        transactionHash: hash,
        marketId: created.args.marketId.toString(),
      });
      console.log(`Published approved proposal ${proposal.id} as market ${created.args.marketId}: ${EXPLORER}/tx/${hash}`);
      // Markets V6: the person who proposed the market gets 20% of its trading fee (owner's decision, 7 Dec 2026).
      // Set right after publishing, before anyone can stake. Never blocks publishing if it fails.
      if (proposal.origin !== "AUTOMATED" && proposal.walletAddress && /^0x[0-9a-fA-F]{40}$/.test(proposal.walletAddress)) {
        await setCreatorFeeRecipient({ publicClient, walletClient } as unknown as BotClients, manager, created.args.marketId, getAddress(proposal.walletAddress)).catch((error) => {
          console.warn(`Creator fee recipient not set for market ${created.args.marketId}:`, error instanceof Error ? error.message : "unknown error");
        });
      }
      await clearFirstSeen(SCOPE.key(`publish-failing:${proposal.id}`));
      publishedThisRun.push({
        marketId: created.args.marketId.toString(),
        question: proposal.question.replace(/[<>&]/g, ""),
        closesAtMs: Number(closeTime) * 1000,
      });
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Unknown error";
        // Most failures clear by themselves on the next run (a transaction still pending, a busy network), and the
        // bot then publishes the market. Only a market that has kept failing for 30 minutes is reported to the
        // admin group, so the owner is never asked to act on something the bot has already done.
        const failingSince = await firstSeenMs(SCOPE.key(`publish-failing:${proposal.id}`));
        if (Date.now() - failingSince < PUBLISH_ALERT_AFTER_MS) {
          console.warn(`Publication for proposal ${proposal.id} will be retried automatically:`, reason);
        } else {
          publicationFailures++;
          publicationReasons.set(shortReason(reason), (publicationReasons.get(shortReason(reason)) ?? 0) + 1);
          console.error(`Publication for proposal ${proposal.id} needs attention (failing for 30+ minutes); continuing so other markets can still be settled:`, reason);
        }
      }
    }

    // Security audit 12 Dec 2026 (finding 3): tell the owner about any market whose fee creator is not the
    // proposer's wallet, such as one named with a stolen bot key. Read-only; never blocks settlement.
    const startRaw = process.env.ASSET_ORACLE_INDEXER_START_BLOCK?.trim();
    await runFeeCreatorWatch({
      publicClient: {
        getBlockNumber: () => publicClient.getBlockNumber(),
        getLogs: (args) => publicClient.getLogs(args),
      },
      chainId: actualChainId,
      manager,
      explorerUrl: EXPLORER,
      scopeKey: SCOPE.key,
      scopeLabel: SCOPE.label,
      // The deployment block setting describes the default chain's contract only.
      startBlock: SCOPE.primary && startRaw && /^\d+$/.test(startRaw) ? BigInt(startRaw) : null,
    });

    // Settlement automation never chooses an outcome. Asset Oracle Verify requires three matching votes
    // from five validator seats; its 48-hour voting deadline and challenge/dispute windows remain authoritative.
    marketCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "marketCount" });
    const currentCount = Number(marketCount);
    const now = BigInt(Math.floor(Date.now() / 1000));
    let payoutBatchesProcessed = 0;
    let refundBatchesProcessed = 0;
    // Version 4 and later contracts support batched participant refunds; older deployments require user claims.
    const contractSendsRefunds = await publicClient
      .readContract({ address: manager, abi: managerAbi, functionName: "heldTradingFeeByMarket", args: [0n] })
      .then(() => true, () => false);
    const scanIds = buildMarketScanIds(currentCount, Number(workerState.rows[0]?.next_market_id ?? 1), MAX_MARKETS_PER_RUN);
    // Markets that closed in the last few hours are read first, so they are closed this run and not when the loop
    // next reaches them (28 Dec 2026).
    const scanOrder = withOverdueFirst(
      await overdueMarketIds(manager),
      orderMarketIdsFromCursor(scanIds, nextPayoutMarketId, currentCount),
      currentCount,
    );
    const orderedMarketIds = scanOrder.ids;
    if (scanOrder.overdueCount > 0) console.log(`Reading ${scanOrder.overdueCount} market(s) past their close time first.`);
    // A time budget for reading markets (28 Dec 2026), so closing, finalising and alerts still run and the next run
    // carries on from here when chain reads are slow (marketLifecycleScheduling.ts).
    const scanStartedAt = Date.now();
    const scanBudget = marketScanBudgetMs();
    let scanStoppedAt: number | null = null;
    for (const [index, id] of orderedMarketIds.entries()) {
      if (Date.now() - scanStartedAt > scanBudget) {
        scanStoppedAt = scanStopId(orderedMarketIds, index, scanOrder.overdueCount, scanIds);
        console.log(`Read ${index} of ${orderedMarketIds.length} markets in ${Math.round(scanBudget / 1000)} s; the next run starts at market ${scanStoppedAt}.`);
        break;
      }
      try {
        const market = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [BigInt(id)] });
        // Version 5: a closed market's result lives on Verify.
        const question = verifyAddress && market.status === 1
          ? await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "verifyQuestionId", args: [BigInt(id)] })
            .then((questionId) => questionId === 0n ? null : publicClient.readContract({ address: verifyAddress, abi: verifyAbi, functionName: "getQuestion", args: [questionId] })
              .then((value) => ({ ...value, id: questionId })))
          : null;
      // Validators must reach consensus within the challenge period after close. Remind the group
      // one hour before the vote-by time (once per market), once the API recommendation is ready.
      if (market.status === 1 && (!verifyAddress || question?.status === VERIFY_STATUS.VOTING)) {
        // Version 5: validators vote on Verify, where voting closes 48 hours after the question was asked.
        const voteBy = question
          ? Number(question.askedAt + VERIFY_VOTING_PERIOD_SECONDS) * 1000
          : voteByMs(Number(market.closeTime) * 1000, Number(market.challengePeriod) * 1000);
        if (Date.now() >= voteBy - REMINDER_LEAD_MS && Date.now() < voteBy && await hasRecommendation(market.resolutionRules)) {
          reminderRows.push({ marketId: String(id), question: market.question.replace(/[<>&]/g, ""), voteByMs: voteBy });
        }
      }
      // Mainnet audit: a result recorded on-chain that disagrees with the prepared evidence is
      // flagged to the owner while it can still be disputed (status 2 = in the challenge window).
      const proposedOnVerify = question?.status === VERIFY_STATUS.PROPOSED;
      if (NETWORK.name === "mainnet" && (market.status === 2 || proposedOnVerify)) {
        const expected = await evidenceOutcome(market.resolutionRules);
        const onchain = expected ? onchainResultMismatch(Number(proposedOnVerify ? question!.outcome : market.outcome), expected) : null;
        if (expected && onchain) {
          mismatchRows.push({
            marketId: String(id),
            question: market.question.replace(/[<>&]/g, ""),
            onchainOutcome: onchain,
            evidenceOutcome: expected,
            disputeByMs: proposedOnVerify
              ? Number(question!.proposedAt + question!.challengePeriod) * 1000
              : Number(market.resolvedAt + market.challengePeriod) * 1000,
          });
        }
      }
      // A staker disputed the result: validators have 7 days to review it, and the team aims for 48 hours (deep audit D2).
      if (market.status === 6 || question?.status === VERIFY_STATUS.DISPUTED) {
        const onVerify = question?.status === VERIFY_STATUS.DISPUTED;
        disputeRows.push({
          marketId: String(id),
          question: market.question.replace(/[<>&]/g, ""),
          decideByMs: onVerify
            ? Number(question.disputeFiledAt + VERIFY_DISPUTE_TIMEOUT_SECONDS) * 1000
            : Number(market.resolvedAt + DISPUTE_RESOLUTION_TIMEOUT_SECONDS) * 1000,
          // Verify records when the dispute was filed; older markets don't, so the bot's first sight of it stands in.
          filedMs: onVerify && question.disputeFiledAt > 0n
            ? Number(question.disputeFiledAt) * 1000
            : await firstSeenMs(SCOPE.key(`dispute-seen:${id}`)),
        });
      }
      const v5Action = verifyAddress && market.status === 1 ? v5ClosedMarketAction(question, market.closeTime, now) : null;
      if (v5Action === "finalize") {
        finalizeQueue.push({ action: "finalize", marketId: String(id), question: market.question.replace(/[<>&]/g, ""), outcome: Number(question?.outcome ?? 0) });
      } else if (v5Action === "expire-voting" && question) {
        // No majority within 48 hours: Verify proposes INVALID (still disputable during the window).
        const hash = await walletClient.writeContract({ address: verifyAddress!, abi: verifyAbi, functionName: "expireVoting", args: [question.id] });
        const receipt = await waitForReceipt(hash);
        if (receipt.status === "success") console.log(`Verify voting closed without a majority for market ${id}; INVALID proposed: ${EXPLORER}/tx/${hash}`);
        else console.error(`expireVoting failed for market ${id}: ${hash}`);
      } else if (v5Action === "wait") {
        // Verify is still deciding.
      } else if (isMarketClosable(market.status, market.closeTime, now)) {
        // Closed together after the scan, in one transaction where the contract supports it.
        closeQueue.push({ action: "close", marketId: String(id), question: market.question.replace(/[<>&]/g, "") });
      } else if (v5Action === "safety-refund" || (!verifyAddress && isUnresolvedRefundDue(market.status, market.closeTime, market.challengePeriod, now))) {
        const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: "refundTimedOutMarket", args: [BigInt(id)] });
        const receipt = await waitForReceipt(hash);
        if (receipt.status === "success") {
          console.log(`Marked unresolved market ${id} refundable after its timeout: ${EXPLORER}/tx/${hash}`);
          refundableThisRun.push({ marketId: String(id), question: market.question.replace(/[<>&]/g, "") });
          // Verify's 30-day safety net; older managers' own timeouts say no reason.
          personalEvents.push({ marketId: String(id), question: market.question, kind: "refundable", ...(v5Action === "safety-refund" ? { reason: "timed_out" as const } : {}) });
        }
        else console.error(`refundTimedOutMarket failed for market ${id}: ${hash}`);
      } else if (!verifyAddress && isMarketFinalizable(market.status, market.resolvedAt, market.challengePeriod, now)) {
        finalizeQueue.push({ action: "finalize", marketId: String(id), question: market.question.replace(/[<>&]/g, ""), outcome: Number(market.outcome) });
      } else if (!verifyAddress && isDisputeRefundDue(market.status, market.resolvedAt, DISPUTE_RESOLUTION_TIMEOUT_SECONDS, now)) {
        const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: "refundDisputedTimeout", args: [BigInt(id)] });
        const receipt = await waitForReceipt(hash);
        if (receipt.status === "success") {
          console.log(`Marked unresolved arbitration market ${id} refundable after timeout: ${EXPLORER}/tx/${hash}`);
          personalEvents.push({ marketId: String(id), question: market.question, kind: "refundable" });
        }
        else console.error(`refundDisputedTimeout failed for market ${id}: ${hash}`);
      } else if (canProcessRefundBatch(market.status, contractSendsRefunds, refundBatchesProcessed, MAX_PAYOUT_BATCHES_PER_RUN)) {
        // Send refunds on (stake, plus the trading fee when the market never had both sides).
        // The money can only go to each participant; anyone skipped can still claim it.
        const participantCount = Number(await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "participantCountByMarket", args: [BigInt(id)] }));
        await database.query(
          "INSERT INTO market_lifecycle_refund_progress (chain_id, manager_address, market_id, next_index) VALUES ($1, $2, $3, 0) ON CONFLICT (chain_id, manager_address, market_id) DO NOTHING",
          [NETWORK.chainId, manager.toLowerCase(), String(id)],
        );
        const progress = await database.query<{ next_index: number }>(
          "SELECT next_index FROM market_lifecycle_refund_progress WHERE chain_id = $1 AND manager_address = $2 AND market_id = $3",
          [NETWORK.chainId, manager.toLowerCase(), String(id)],
        );
        const startIndex = Number(progress.rows[0]?.next_index ?? 0);
        if (participantCount === 0 || !Number.isInteger(startIndex) || startIndex < 0 || startIndex >= participantCount) continue;
        const batchSize = getPayoutBatchSize(participantCount, startIndex, Number(PAYOUT_BATCH_SIZE));
        const hash = await walletClient.writeContract({
          address: manager,
          abi: managerAbi,
          functionName: "distributeRefunds",
          args: [BigInt(id), BigInt(startIndex), BigInt(batchSize)],
        });
        const receipt = await waitForReceipt(hash);
        if (receipt.status !== "success") throw new Error(`distributeRefunds failed for market ${id}: ${hash}`);
        await database.query(`INSERT INTO market_lifecycle_transactions (chain_id, manager_address, market_id, transaction_type, transaction_hash) VALUES (${NETWORK.chainId}, lower($1), $2, $3, lower($4)) ON CONFLICT (chain_id, transaction_hash, market_id) DO NOTHING`, [manager, String(id), "REFUND", hash]);
        await database.query(
          "UPDATE market_lifecycle_refund_progress SET next_index = $4, updated_at = NOW() WHERE chain_id = $1 AND manager_address = $2 AND market_id = $3",
          [NETWORK.chainId, manager.toLowerCase(), String(id), startIndex + batchSize],
        );
        refundBatchesProcessed++;
        console.log(`Sent refunds for market ${id} (participants ${startIndex}-${startIndex + batchSize - 1}): ${EXPLORER}/tx/${hash}`);
      } else if (canProcessPayoutBatch(market.status, payoutBatchesProcessed, MAX_PAYOUT_BATCHES_PER_RUN)) {
        const participantCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "participantCountByMarket", args: [BigInt(id)] });
        const claimCount = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "claimCountByMarket", args: [BigInt(id)] });
        if (participantCount === 0n || claimCount >= participantCount) {
          await database.query("DELETE FROM market_lifecycle_payout_progress WHERE chain_id = $1 AND manager_address = $2 AND market_id = $3", [NETWORK.chainId, manager.toLowerCase(), String(id)]);
          continue;
        }

        await database.query(
          "INSERT INTO market_lifecycle_payout_progress (chain_id, manager_address, market_id, next_index) VALUES ($1, $2, $3, 0) ON CONFLICT (chain_id, manager_address, market_id) DO NOTHING",
          [NETWORK.chainId, manager.toLowerCase(), String(id)],
        );
        const progress = await database.query<{ next_index: number }>(
          "SELECT next_index FROM market_lifecycle_payout_progress WHERE chain_id = $1 AND manager_address = $2 AND market_id = $3",
          [NETWORK.chainId, manager.toLowerCase(), String(id)],
        );
        const startIndex = normalizePayoutStartIndex(Number(participantCount), Number(progress.rows[0]?.next_index ?? 0));
        if (startIndex === 0 && Number(progress.rows[0]?.next_index ?? 0) !== 0) {
          await database.query(
            "UPDATE market_lifecycle_payout_progress SET next_index = 0, updated_at = NOW() WHERE chain_id = $1 AND manager_address = $2 AND market_id = $3",
            [NETWORK.chainId, manager.toLowerCase(), String(id)],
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
        await database.query(`INSERT INTO market_lifecycle_transactions (chain_id, manager_address, market_id, transaction_type, transaction_hash) VALUES (${NETWORK.chainId}, lower($1), $2, $3, lower($4)) ON CONFLICT (chain_id, transaction_hash, market_id) DO NOTHING`, [manager, String(id), "PAYOUT", hash]);
        await database.query(
          "UPDATE market_lifecycle_payout_progress SET next_index = $4, updated_at = NOW() WHERE chain_id = $1 AND manager_address = $2 AND market_id = $3",
          [NETWORK.chainId, manager.toLowerCase(), String(id), startIndex + Number(batchSize)],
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
        console.error(`Lifecycle processing failed for market ${id}; continuing with the next market:`, error instanceof Error ? error.message : "Unknown error");
      }
    }
    // Close and finalise everything that is due, in batches. A batch skips any market that is not
    // ready; each market's status is read back so only real changes are announced. If the contract
    // has no batch functions (an older deployment), each market is sent on its own.
    const applyQueue = async (
      queue: Array<CouldNotItem & { outcome?: number }>,
      batchFunction: "closeMarkets" | "finalizeMarkets",
      singleFunction: "closeMarket" | "finalizeMarket",
      doneStatuses: readonly number[],
      onDone: (item: CouldNotItem & { outcome?: number }, hash: Hex, resultingStatus: number) => Promise<void>,
    ) => {
      for (let start = 0; start < queue.length; start += MAX_BATCH) {
        const group = queue.slice(start, start + MAX_BATCH);
        let hashes = new Map<string, Hex>();
        const sendSingles = async (items: typeof group) => {
          for (const item of items) {
            try {
              const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: singleFunction, args: [BigInt(item.marketId)] });
              const receipt = await waitForReceipt(hash);
              if (receipt.status === "success") hashes.set(item.marketId, hash);
            } catch (singleError) {
              console.error(`${singleFunction} failed for market ${item.marketId}:`, singleError instanceof Error ? singleError.message : "Unknown error");
            }
          }
        };
        try {
          const args = [group.map((item) => BigInt(item.marketId))] as const;
          // The batch wraps each market in try/catch, so a gas estimate can come back too low: the batch still
          // "succeeds" while a market inside it runs out of gas and is skipped. Send it with generous headroom.
          const estimate = await publicClient.estimateContractGas({ account, address: manager, abi: managerAbi, functionName: batchFunction, args });
          const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: batchFunction, args, gas: batchGasLimit(estimate, group.length) });
          const receipt = await waitForReceipt(hash);
          if (receipt.status !== "success") throw new Error(`${batchFunction} reverted: ${hash}`);
          hashes = new Map(group.map((item) => [item.marketId, hash]));
          // Any market the batch skipped gets its own transaction straight away, instead of waiting for a later run.
          const skipped: typeof group = [];
          for (const item of group) {
            const after = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [BigInt(item.marketId)] }).catch(() => null);
            if (after && !doneStatuses.includes(after.status)) { hashes.delete(item.marketId); skipped.push(item); }
          }
          if (skipped.length > 0) {
            console.warn(`${batchFunction} skipped ${skipped.length} market(s); sending them one by one: ${skipped.map((item) => item.marketId).join(", ")}`);
            await sendSingles(skipped);
          }
        } catch (error) {
          console.warn(`${batchFunction} unavailable or failed; sending one transaction per market:`, error instanceof Error ? error.message : "Unknown error");
          await sendSingles(group);
        }
        for (const item of group) {
          const hash = hashes.get(item.marketId);
          try {
            const after = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [BigInt(item.marketId)] });
            if (hash && doneStatuses.includes(after.status)) await onDone(item, hash, Number(after.status));
            else couldNotThisRun.push({ action: item.action, marketId: item.marketId, question: item.question });
          } catch (readError) {
            console.error(`Could not confirm market ${item.marketId} after ${singleFunction}:`, readError instanceof Error ? readError.message : "Unknown error");
          }
        }
      }
    };
    // A market closes as CLOSED (both sides staked: Verify decides) or straight to REFUNDABLE (one side or nobody
    // staked: no result needed, everyone is refunded). Both are a successful close.
    await applyQueue(closeQueue, "closeMarkets", "closeMarket", [1, 4], async (item, hash, resultingStatus) => {
      if (resultingStatus === 4) {
        console.log(`Voided expired market ${item.marketId}; refunds are available: ${EXPLORER}/tx/${hash}`);
        refundableThisRun.push({ marketId: item.marketId, question: item.question });
        personalEvents.push({ marketId: item.marketId, question: item.question, kind: "refundable", reason: "one_sided" });
        return;
      }
      console.log(`Closed expired market ${item.marketId}; Verify resolution started: ${EXPLORER}/tx/${hash}`);
      closedThisRun.push({ marketId: item.marketId, question: item.question });
      personalEvents.push({ marketId: item.marketId, question: item.question, kind: "closed" });
    });
    await applyQueue(finalizeQueue, "finalizeMarkets", "finalizeMarket", [3], async (item, hash) => {
      await database.query(`INSERT INTO market_lifecycle_transactions (chain_id, manager_address, market_id, transaction_type, transaction_hash) VALUES (${NETWORK.chainId}, lower($1), $2, $3, lower($4)) ON CONFLICT (chain_id, transaction_hash, market_id) DO NOTHING`, [manager, item.marketId, "FINALIZATION", hash]);
      console.log(`Finalized validator-resolved market ${item.marketId}: ${EXPLORER}/tx/${hash}`);
      finalizedThisRun.push({ marketId: item.marketId, question: item.question, outcome: outcomeLabel(Number(item.outcome)) });
      personalEvents.push({ marketId: item.marketId, question: item.question, kind: "finalized", outcome: Number(item.outcome) });
    });

    // Send credited fees on to the treasury, the validator pool and the validators, at most once an
    // hour and only above a small minimum so gas is not wasted. Older contracts have no withdrawFor;
    // then this quietly does nothing.
    try {
      const hourKey = SCOPE.key(`fee-sweep:${Math.floor(Date.now() / 3_600_000)}`);
      const claimed = await database.query("INSERT INTO bot_periodic_tasks (task_key) VALUES ($1) ON CONFLICT (task_key) DO NOTHING", [hourKey]);
      if (claimed.rowCount === 1) {
        const [treasury, pool] = await Promise.all([
          publicClient.readContract({ address: manager, abi: managerAbi, functionName: "treasury" }),
          publicClient.readContract({ address: manager, abi: managerAbi, functionName: "validatorRewardPool" }),
        ]);
        const minimum = FEE_SWEEP_MIN_WHOLE_TOKENS * 10n ** BigInt(feeTokenDecimals);
        const recipients = [...new Set([treasury, pool, ...activeValidatorAddresses()].map((value) => getAddress(value)))];
        for (const recipient of recipients) {
          const owed = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "withdrawable", args: [recipient, FEE_TOKEN] });
          if (owed < minimum) continue;
          try {
            const hash = await walletClient.writeContract({ address: manager, abi: managerAbi, functionName: "withdrawFor", args: [recipient, FEE_TOKEN] });
            const receipt = await waitForReceipt(hash);
            console.log(`${receipt.status === "success" ? "Sent" : "Could not send"} ${owed} credited fee units to ${recipient}: ${EXPLORER}/tx/${hash}`);
          } catch (error) {
            // A blocked recipient keeps its balance in the contract; it never affects anyone else.
            console.warn(`Could not send credited fees to ${recipient}:`, error instanceof Error ? error.message : "Unknown error");
          }
        }
        await database.query("DELETE FROM bot_periodic_tasks WHERE task_key LIKE $2 AND task_key <> $1", [hourKey, `${SCOPE.key("fee-sweep:")}%`]);
      }
    } catch (error) {
      console.log("Fee sending skipped:", error instanceof Error ? error.message : "Unknown error");
    }

    if (scanIds.length > 0) {
      const nextMarketId = cursorAfterScan(scanIds, scanStoppedAt, currentCount);
      await database.query(
        "UPDATE market_lifecycle_worker_state SET next_market_id = $2, updated_at = NOW() WHERE worker_key = $1",
        [WORKER_KEY, nextMarketId],
      );
    }

    // Only tables someone must act on are sent; each market at most once, and a failed send is retried next run.
    // Published, closed, finalized and refundable markets need nobody's action, so they are not announced.
    // A failed alert must never affect settlement.
    try {
      // Admin group: markets the bot could not move on, approved markets that expired unpublished, and results that
      // disagree with the evidence.
      // Like publishing: a market the bot could not close or finalise is reported only after 30 minutes of retries.
      const stuck: typeof couldNotThisRun = [];
      for (const item of couldNotThisRun) {
        if (Date.now() - await firstSeenMs(SCOPE.key(`could-not-${item.action}:${item.marketId}`)) >= PUBLISH_ALERT_AFTER_MS) stuck.push(item);
      }
      await sendDigestOnce(stuck.filter((item) => item.action === "close"), (item) => SCOPE.key(`could-not-close:${item.marketId}`), (group) => SCOPE.label(buildCouldNotDigest(group)), "admin");
      await sendDigestOnce(stuck.filter((item) => item.action === "finalize"), (item) => SCOPE.key(`could-not-finalize:${item.marketId}`), (group) => SCOPE.label(buildCouldNotDigest(group)), "admin");
      await sendDigestOnce(expiredThisRun, (item) => SCOPE.key(`expired-unpublished:${item.id}`), (group) => SCOPE.label(buildExpiredDigest(group)), "admin");
      // Keyed by outcome too, so a result changed after a dispute is checked again.
      await sendDigestOnce(mismatchRows, (item) => SCOPE.key(`result-mismatch:${item.marketId}:${item.onchainOutcome}`), (group) => SCOPE.label(buildResultMismatchDigest(group)), "admin");
      // Validators group: votes still missing near the deadline, and disputes to decide.
      await sendDigestOnce(reminderRows, (item) => SCOPE.key(`reminder:${item.marketId}`), (group) => SCOPE.label(buildVoteReminder(group)), "validators");
      await sendDisputeAlerts(disputeRows, { key: (key) => SCOPE.key(key), label: (text) => SCOPE.label(text) });
    } catch (error) {
      console.error("Could not send lifecycle digests:", error instanceof Error ? error.message : "Unknown error");
    }

    // Deep audit D6: every announced validator seat change, to the admin and validators groups, once each. A failed
    // read only skips this pass.
    try {
      const reads = await Promise.all([0n, 1n, 2n, 3n, 4n].map(async (seat) => {
        const [current, pending, effectiveAt] = await Promise.all([
          publicClient.readContract({ address: verifyAddress, abi: verifySeatAbi, functionName: "validators", args: [seat] }),
          publicClient.readContract({ address: verifyAddress, abi: verifySeatAbi, functionName: "pendingValidator", args: [seat] }),
          publicClient.readContract({ address: verifyAddress, abi: verifySeatAbi, functionName: "pendingValidatorEffectiveAt", args: [seat] }),
        ]);
        return { current, pending, effectiveAt };
      }));
      const seatChanges = pendingSeatChanges(reads);
      await sendSeatChangeAlerts(seatChanges, { verify: verifyAddress, key: (key) => SCOPE.key(key), label: (text) => SCOPE.label(text) }, { notifyOnce, ownerTagLine });
      // SolidityScan review S1: an incoming validator that holds a position (often gifted, to block its vote) is
      // reported to the admin group. Reads nothing while no seat change is announced.
      await sendPendingValidatorPositionAlerts(
        seatChanges,
        { chainId: actualChainId, manager, key: (key) => SCOPE.key(key), label: (text) => SCOPE.label(text) },
        {
          query: async <T>(sql: string, values: unknown[]) => ({ rows: (await database.query(sql, values)).rows as T[] }),
          hasPosition: (marketId, wallet) => publicClient.readContract({ address: manager, abi: hasPositionAbi, functionName: "hasPosition", args: [BigInt(marketId), getAddress(wallet)] }),
          sendDigest: sendDigestOnce,
          ownerTagLine,
        },
      ).catch((error) => console.error("Could not check incoming validators' positions:", error instanceof Error ? error.message : "Unknown error"));
    } catch (error) {
      console.error("Could not check validator seat changes:", error instanceof Error ? error.message : "Unknown error");
    }

    // Full audit N5: stakes over the "Can be influenced" caps (only possible straight through the contract), to the
    // admin group once each. A failed read only skips this pass.
    try {
      await sendLargeStakeAlerts(
        { chainId: actualChainId, manager, decimals: feeTokenDecimals, symbol: NETWORK.feeToken.symbol, key: (key) => SCOPE.key(key), label: (text) => SCOPE.label(text) },
        {
          query: async <T>(sql: string, values: unknown[]) => ({ rows: (await database.query(sql, values)).rows as T[] }),
          readPool: async (marketId) => {
            const market = await publicClient.readContract({ address: manager, abi: managerAbi, functionName: "getMarket", args: [BigInt(marketId)] });
            return market.totalYes + market.totalNo;
          },
          notifyOnce,
          ownerTagLine,
        },
      );
    } catch (error) {
      console.error("Could not check large stakes on movable markets:", error instanceof Error ? error.message : "Unknown error");
    }

    // Close proposals whose change request was not answered in time, refunding any escrowed fee.
    // This must never stop settlement, so every failure is contained here. The fee escrow is the default chain's.
    if (SCOPE.primary) try {
      const expiry = await processExpiredChangeRequests({ publicClient, walletClient, account: account.address });
      if (expiry.closedFree + expiry.refunded + expiry.skipped + expiry.failed > 0) {
        console.log(`Expired change requests: ${expiry.closedFree} closed, ${expiry.refunded} refunded, ${expiry.skipped} left for a reviewer, ${expiry.failed} failed.`);
      }
      // Closed or refunded automatically needs nobody; only a failure goes to the admin group.
      if (expiry.failed > 0) {
        await notifyOnce(`change-expiry-failed:${Math.floor(Date.now() / 3_600_000)}`, adminCard({
          icon: "⚠️", title: `${expiry.failed} expired proposal ${expiry.failed === 1 ? "request" : "requests"} could not be closed automatically`,
          action: "Check the proposals list in Admin.",
        }), "admin");
      }
    } catch (error) {
      console.error("Could not process expired proposal change requests:", error instanceof Error ? error.message : "Unknown error");
    }

    // Personal alerts never affect settlement: every failure is contained inside notifyStakers.
    const personalSent = await notifyStakers(publicClient, manager, personalEvents, process.env.PUBLIC_SITE_URL?.trim() || NETWORK.corsOrigins[0] || "", SCOPE.primary ? "" : `chain-${actualChainId}:`, { decimals: feeTokenDecimals, symbol: NETWORK.feeToken.symbol });
    if (personalSent > 0) console.log(`Sent ${personalSent} personal Telegram alert(s).`);

    // Mainnet (Markets V6): roll parlays on and return buyers' money from ended exchange orders. Never blocks settlement.
    try {
      const kept = await runV6Keeper({ publicClient, walletClient, waitForReceipt, manager } as unknown as Parameters<typeof runV6Keeper>[0]);
      if (kept.advanced + kept.closed > 0) console.log(`Moved on ${kept.advanced} parlay(s); returned money from ${kept.closed} ended buy order(s).`);
    } catch (error) {
      console.error("Parlay and exchange housekeeping failed:", error instanceof Error ? error.message : "Unknown error");
    }

    // Match cards run as their own bot job (matchCardWorker.ts, owner 27 Dec 2026), so this job's time limit can't
    // hold them up.

    // Close proposals whose fee the payer took back after 14 days without a review (default chain's escrow).
    if (SCOPE.primary) try {
      const reclaimed = await syncReclaimedProposalFees({ publicClient });
      if (reclaimed > 0) {
        // Already done automatically: logged, not announced.
        console.log(`Closed ${reclaimed} proposal(s) whose fee was reclaimed by the payer.`);
      }
    } catch (error) {
      console.error("Could not check for reclaimed proposal fees:", error instanceof Error ? error.message : "Unknown error");
    }

    // Fail the run only after settlement has finished, so GitHub Actions alerts you
    // about the stuck proposal without ever blocking other markets.
    if (publicationFailures > 0) {
      console.error(`${publicationFailures} approved proposal(s) could not be published and need manual review. Settlement of other markets still ran.`);
      // At most one alert per hour, however often the worker runs.
      await notifyOnce(SCOPE.key(`publication-failure:${Math.floor(Date.now() / 3_600_000)}`), SCOPE.label(buildPublicationFailureMessage(publicationFailures, [...publicationReasons].sort((a, b) => b[1] - a[1]))), "admin");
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

async function createLifecycleTransactionTables(): Promise<void> {
  await database.query(`CREATE TABLE IF NOT EXISTS market_lifecycle_transactions (id BIGSERIAL PRIMARY KEY, chain_id INTEGER NOT NULL, manager_address TEXT NOT NULL, market_id TEXT NOT NULL, transaction_type TEXT NOT NULL, transaction_hash TEXT NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await database.query(`ALTER TABLE market_lifecycle_transactions DROP CONSTRAINT IF EXISTS market_lifecycle_transactions_chain_id_check`);
  // One batch transaction can finalise many markets, so a hash is unique per market, not overall.
  await database.query("ALTER TABLE market_lifecycle_transactions DROP CONSTRAINT IF EXISTS market_lifecycle_transactions_transaction_hash_key");
  await database.query("DROP INDEX IF EXISTS market_lifecycle_transactions_hash_market_idx");
  await database.query("CREATE UNIQUE INDEX IF NOT EXISTS market_lifecycle_transactions_chain_hash_market_idx ON market_lifecycle_transactions (chain_id, transaction_hash, market_id)");
  await database.query("CREATE TABLE IF NOT EXISTS bot_periodic_tasks (task_key TEXT PRIMARY KEY, ran_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
}
