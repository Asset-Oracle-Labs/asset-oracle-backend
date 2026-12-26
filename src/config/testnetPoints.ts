/**
 * Testnet points carried over to mainnet (owner's decision, 19 Dec 2026). Each wallet keeps its all-time testnet
 * points on mainnet: they count toward the all-time total and the tier (Bronze 100, Silver 1,000, Gold 5,000,
 * Diamond 20,000), but not toward any monthly season board, so the first mainnet season starts at zero for everyone.
 * Nothing else carries over from testnet except the Early Tester badge (src/config/earlyTesters.ts).
 *
 * Copied from the testnet `leaderboard_point_events` table on 26 Dec 2026 (first copy 19 Dec): every wallet whose
 * all-time testnet total was above zero (owner adjustments included). Lowercase, highest first. Since 26 Dec mainnet
 * also reads testnet's points every 10 minutes and follows them (services/testnetCarryover.ts, TESTNET_POINTS_SYNC);
 * this list is what mainnet uses at start and whenever that sync is off or testnet can't be reached.
 */
const ENTRIES: ReadonlyArray<readonly [wallet: string, points: number]> = [
  ["0x2dc55df612461ded5c2e80c7937f17b79b85eb57", 1636],
  ["0x6649ba8956230c2fee169712bf661f259444fa9c", 1229],
  ["0xf47fdcda9f1d80eea752ac8575472edce1c4cf95", 846],
  ["0x2581b1263a502055b82367d738d4be5b00b06316", 291],
  ["0x35d4e4450ce241e77496bf30be43749ccf7c4167", 208],
  ["0x855e60727db01aa38d5676186b9944d3122ee25b", 190],
  ["0x2e03a599d77bff3b590831239de18b6de7077fc2", 150],
  ["0xf81bdbc5997d027abe7cfe7d2683eb49dfdc3258", 150],
  ["0x6780307ec063d215df7c11587d157fd8db3f9391", 110],
  ["0x6ca0fc52c594a232329a0c20ac6c029ca1a3a7c4", 92],
  ["0x8943159df37f511e35d97a76643cec0b69e8f89f", 12],
];

/** Wallet (lowercase) → testnet all-time points. */
export const TESTNET_POINTS_SNAPSHOT: ReadonlyMap<string, number> = new Map(
  ENTRIES.map(([wallet, points]) => [wallet.toLowerCase(), points]),
);

/** The list as written, for the format check in testnetPoints.test.ts. */
export const TESTNET_POINTS_ENTRIES = ENTRIES;
