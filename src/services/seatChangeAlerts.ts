/**
 * Deep audit D6: the owner can replace a Verify validator seat 48 hours after announcing it, and three replaced seats
 * would control results. Every announcement is posted to the admin and validators groups the moment the bot sees it,
 * so a change nobody planned (a stolen owner key) can be cancelled before it takes effect.
 *
 * The bot reads the pending replacement of each of the five seats on every pass (no event scanning, so nothing is
 * missed after a restart). Each announcement (seat, new wallet, time) is posted once.
 */
type Notify = (key: string, text: string, audience: "admin" | "validators") => Promise<boolean>;

export type PendingSeatChange = { seat: number; current: string; replacement: string; effectiveAtMs: number };

const ZERO = "0x0000000000000000000000000000000000000000";
const short = (wallet: string) => `${wallet.slice(0, 6)}…${wallet.slice(-4)}`;
const safe = (wallet: string) => (/^0x[0-9a-fA-F]{40}$/.test(wallet) ? wallet : "unknown");

export const lagosTime = (ms: number) =>
  new Date(ms).toLocaleString("en-GB", { timeZone: "Africa/Lagos", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false });

/** Pure: the pending changes from the five seats' reads (seat index 0 to 4). Empty seats and blanks are left out. */
export function pendingSeatChanges(reads: ReadonlyArray<{ current: string; pending: string; effectiveAt: bigint | number }>): PendingSeatChange[] {
  const out: PendingSeatChange[] = [];
  reads.forEach((read, index) => {
    if (!read.pending || read.pending.toLowerCase() === ZERO) return;
    const effectiveAtMs = Number(read.effectiveAt) * 1000;
    if (!Number.isFinite(effectiveAtMs) || effectiveAtMs <= 0) return;
    out.push({ seat: index + 1, current: safe(read.current), replacement: safe(read.pending), effectiveAtMs });
  });
  return out;
}

/** Pure: the post for one announced seat change. */
export function seatChangeText(change: PendingSeatChange, now = Date.now()): string {
  const hoursLeft = Math.max(0, Math.round((change.effectiveAtMs - now) / 3_600_000));
  return [
    "<b>🪑 VALIDATOR SEAT CHANGE ANNOUNCED</b>",
    `Seat ${change.seat} on Asset Oracle Verify is set to change from <code>${short(change.current)}</code> to <code>${short(change.replacement)}</code>.`,
    `It can take effect from ${lagosTime(change.effectiveAtMs)} Lagos time (about ${hoursLeft} hours from now).`,
    "",
    "If nobody planned this, the owner wallet can cancel it before then (cancel the seat replacement on Verify). Three replaced seats would control results.",
    `New wallet in full: <code>${change.replacement}</code>`,
  ].join("\n");
}

/** Posts each pending change once to the admin group (owner tagged) and the validators group. */
export async function sendSeatChangeAlerts(
  changes: ReadonlyArray<PendingSeatChange>,
  scope: { verify: string; key: (key: string) => string; label: (text: string) => string; now?: number },
  deps: { notifyOnce: Notify; ownerTagLine: () => string },
): Promise<number> {
  let sent = 0;
  for (const change of changes) {
    const id = `seat-change:${scope.verify.toLowerCase()}:${change.seat}:${change.replacement.toLowerCase()}:${change.effectiveAtMs}`;
    const text = scope.label(seatChangeText(change, scope.now));
    const tag = deps.ownerTagLine();
    if (await deps.notifyOnce(scope.key(id), tag ? `${text}\n${tag}` : text, "admin")) sent += 1;
    await deps.notifyOnce(scope.key(id), text, "validators");
  }
  return sent;
}
