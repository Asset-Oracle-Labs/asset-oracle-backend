import "dotenv/config";
import { database } from "../config/database.js";
import { initializeTelegramLinkStore, processTelegramUpdates, telegramAlertsAvailable } from "../services/telegramLinks.js";

/** Reads private messages sent to the bot (Start / Stop) and links or unlinks wallets. Run every few seconds by the bot. */
async function main(): Promise<void> {
  if (!telegramAlertsAvailable()) return;
  try {
    await initializeTelegramLinkStore();
    const handled = await processTelegramUpdates();
    if (handled > 0) console.log(`Handled ${handled} Telegram message(s).`);
  } finally {
    await database.end().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error("Telegram updates worker stopped:", error instanceof Error ? error.message.slice(0, 200) : "Unknown error");
  process.exitCode = 1;
});
