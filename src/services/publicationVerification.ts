import { NETWORK } from "../config/network.js";

/**
 * Challenge period every newly published market uses: 1 hour, the shortest the contract allows (1 hour to 7 days).
 * It is both the validators' voting window after close and the dispute window after a result.
 */
export const REQUIRED_CHALLENGE_PERIOD_SECONDS = 3600;
/** Markets published earlier used 3 hours; they stay valid and keep their own period on-chain. */
export const LEGACY_CHALLENGE_PERIOD_SECONDS = 10800;

export type PublicationEvidence = {
  expectedChainId: number;
  actualChainId: number;
  receiptStatus: "success" | "reverted";
  transactionTo: string | null;
  transactionFrom: string;
  managerAddress: string;
  authenticatedWallet: string;
  marketId: string;
  eventMarketId: string | null;
  expectedQuestion: string;
  eventQuestion: string | null;
  eventStablecoin: number | null;
  eventCloseTime: bigint | null;
  expectedCloseTime: bigint;
  marketChallengePeriod: number;
  eventCreator: string | null;
};

export function verifyPublicationEvidence(evidence: PublicationEvidence): string | null {
  if (evidence.marketChallengePeriod !== REQUIRED_CHALLENGE_PERIOD_SECONDS &&
      evidence.marketChallengePeriod !== LEGACY_CHALLENGE_PERIOD_SECONDS) {
    return `On-chain market challenge period must be exactly ${REQUIRED_CHALLENGE_PERIOD_SECONDS} seconds.`;
  }
  if (evidence.expectedChainId !== NETWORK.chainId || evidence.actualChainId !== NETWORK.chainId ||
      evidence.actualChainId !== evidence.expectedChainId) {
    return `Configured RPC does not report the expected ${NETWORK.label} chain ID.`;
  }
  if (evidence.receiptStatus !== "success") {
    return "The submitted transaction did not succeed on-chain.";
  }
  if (!evidence.transactionTo ||
      evidence.transactionTo.toLowerCase() !== evidence.managerAddress.toLowerCase()) {
    return "Transaction target does not match the configured market manager.";
  }
  if (evidence.transactionFrom.toLowerCase() !== evidence.authenticatedWallet.toLowerCase()) {
    return "Transaction sender does not match the authenticated market-creator wallet.";
  }
  if (
    evidence.eventMarketId !== evidence.marketId ||
    evidence.eventQuestion !== evidence.expectedQuestion ||
    evidence.eventStablecoin !== NETWORK.feeToken.stablecoinIndex ||
    evidence.eventCloseTime !== evidence.expectedCloseTime ||
    !evidence.eventCreator ||
    evidence.eventCreator.toLowerCase() !== evidence.authenticatedWallet.toLowerCase()
  ) {
    return "Receipt does not contain a matching MarketCreated event for this approved proposal and creator wallet.";
  }
  return null;
}
