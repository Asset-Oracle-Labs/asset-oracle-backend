/**
 * Early Testers carried over to mainnet, so those wallets keep the "Early Tester" badge there. Copied from the testnet
 * list (GET https://<testnet API>/api/engagement/early-testers, the `early_testers` table) on 19 Dec 2026: every wallet
 * with 5+ settled predictions on testnet at that time. Lowercase, oldest first. To add wallets that qualify later,
 * copy the list again before mainnet switch-on. See docs/MAINNET-READINESS-GATE.md.
 */
const WALLETS: readonly string[] = [
  "0x2dc55df612461ded5c2e80c7937f17b79b85eb57", // qualified 13 Dec 2026
  "0x6649ba8956230c2fee169712bf661f259444fa9c", // qualified 15 Dec 2026
  "0xf47fdcda9f1d80eea752ac8575472edce1c4cf95", // qualified 15 Dec 2026
];

export const EARLY_TESTERS_SNAPSHOT: ReadonlySet<string> = new Set(WALLETS.map((wallet) => wallet.toLowerCase()));

/** The list as written, for the format check in earlyTesters.test.ts. */
export const EARLY_TESTERS_WALLETS: readonly string[] = WALLETS;
