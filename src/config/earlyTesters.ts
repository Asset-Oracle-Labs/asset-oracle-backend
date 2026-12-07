/**
 * Early Testers carried over to mainnet. Empty until mainnet launch: then fill it from the testnet list at
 * GET https://<testnet API>/api/engagement/early-testers (lowercase wallet addresses), so those wallets keep the
 * "Early Tester" badge on mainnet. See docs/MAINNET-READINESS-GATE.md.
 */
const WALLETS: readonly string[] = [];

export const EARLY_TESTERS_SNAPSHOT: ReadonlySet<string> = new Set(WALLETS.map((wallet) => wallet.toLowerCase()));
