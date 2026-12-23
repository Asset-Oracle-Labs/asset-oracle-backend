import "dotenv/config";
import { database } from "../config/database.js";
import { rewardsTargets } from "../services/rewardsRunner.js";
import { watchRewardsPots } from "../services/rewardsPotWatch.js";

/** One pass of the rewards pot watcher (services/rewardsPotWatch.ts). Run by .github/workflows/rewards-pot-watcher.yml. */
async function main(): Promise<void> {
  try {
    const failed = await watchRewardsPots(rewardsTargets());
    if (failed > 0) process.exitCode = 2;
  } finally {
    await database.end().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error("Rewards pot watcher stopped:", error instanceof Error ? error.message.slice(0, 200) : "Unknown error");
  process.exitCode = 1;
});
