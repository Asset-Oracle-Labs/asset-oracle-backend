/**
 * Whether the API finished its start-up (database tables, checks), and if not, why. The health page shows it, so a
 * server that cannot reach its database says so instead of restarting in a loop.
 */
type StartupState = { ready: boolean; problem: string | null; attempts: number; lastAttemptAt: string | null };

const state: StartupState = { ready: false, problem: null, attempts: 0, lastAttemptAt: null };

/** Error text safe to show publicly: no connection strings, passwords or keys. */
export function publicProblem(error: unknown): string {
  const raw = error instanceof Error ? error.message : "Unknown error";
  return raw
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[database URL]")
    // RPC and other service URLs can carry a provider key in the path or query.
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, "[url]")
    .replace(/0x[0-9a-fA-F]{64}/g, "[hidden]")
    .slice(0, 200);
}

export function startupAttempted(): void {
  state.attempts += 1;
  state.lastAttemptAt = new Date().toISOString();
}

export function startupFailed(error: unknown): void {
  state.ready = false;
  state.problem = publicProblem(error);
}

export function startupSucceeded(): void {
  state.ready = true;
  state.problem = null;
}

export function startupState(): Readonly<StartupState> {
  return { ...state };
}
