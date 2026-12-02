/**
 * Runs the API server and the bot in one service (one Render plan), for while traffic is small.
 * Docker Command: node dist/serverWithBot.js
 *
 * The bot supervisor runs as a child process: if it stops, it is restarted after 30 seconds and the API keeps
 * serving. The API server runs in this process, so if it stops, the whole service restarts.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const supervisor = join(here, "workers", "botSupervisor.js");
const RESTART_DELAY_MS = 30_000;

let bot: ReturnType<typeof spawn> | null = null;
let stopping = false;

function startBot(): void {
  // BOT_EMBEDDED: the API below listens on PORT, so the bot must not open its own health page there.
  bot = spawn(process.execPath, [supervisor], { stdio: "inherit", env: { ...process.env, BOT_EMBEDDED: "true" } });
  bot.on("exit", (code, signal) => {
    if (stopping) return;
    console.error(`Bot supervisor stopped (code ${code ?? "none"}, signal ${signal ?? "none"}); restarting in 30 seconds.`);
    setTimeout(startBot, RESTART_DELAY_MS).unref();
  });
}

for (const event of ["SIGTERM", "SIGINT"] as const) {
  process.once(event, () => {
    stopping = true;
    bot?.kill(event);
  });
}

startBot();
await import("./server.js");
