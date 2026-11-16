/** The bot keeps trying for this long after a market's resolution time, so a late observation is still collected. */
export const EVIDENCE_GRACE_MS = 6 * 3_600_000;

type EvidenceCandidate = {
  status: string;
  resolvesAt: string | Date;
  resolutionRule?: { sourceId?: string; observationTime?: string };
};

/**
 * Select approved proposals the bot can collect provider evidence for right now:
 * - the market uses a data provider (validator-decided markets have nothing to collect),
 * - its observation time has arrived (collecting earlier always fails and would use up a slot),
 * - and it is not far past its resolution time.
 * The soonest deadline comes first.
 */
export function selectEvidenceEligibleProposals<T extends EvidenceCandidate>(proposals: T[], now = Date.now()): T[] {
  return proposals
    .filter((proposal) => {
      if (proposal.status !== "APPROVED") return false;
      const source = String(proposal.resolutionRule?.sourceId ?? "").trim().toLowerCase();
      if (source === "human-validation") return false;
      const resolves = Date.parse(String(proposal.resolvesAt));
      if (!Number.isFinite(resolves)) return false;
      const observationText = proposal.resolutionRule?.observationTime;
      const observation = observationText ? Date.parse(observationText) : NaN;
      if (Number.isFinite(observation) && observation > now) return false;
      const lastUsefulMoment = Math.max(resolves, Number.isFinite(observation) ? observation : resolves) + EVIDENCE_GRACE_MS;
      return now <= lastUsefulMoment;
    })
    .sort((a, b) => Date.parse(String(a.resolvesAt)) - Date.parse(String(b.resolvesAt)));
}

/** The longest the admin is still told about a missed market, so old history never floods the group. */
export const MISSED_ALERT_MAX_AGE_MS = 3 * 24 * 3_600_000;

/**
 * Approved provider-backed proposals whose bot window has closed. If none of them has stored evidence,
 * the admin has to collect it by hand.
 */
export function selectEvidenceMissedProposals<T extends EvidenceCandidate>(proposals: T[], now = Date.now()): T[] {
  return proposals.filter((proposal) => {
    if (proposal.status !== "APPROVED") return false;
    const source = String(proposal.resolutionRule?.sourceId ?? "").trim().toLowerCase();
    if (source === "human-validation") return false;
    const resolves = Date.parse(String(proposal.resolvesAt));
    if (!Number.isFinite(resolves)) return false;
    const observation = Date.parse(String(proposal.resolutionRule?.observationTime ?? ""));
    const lastUseful = Math.max(resolves, Number.isFinite(observation) ? observation : resolves) + EVIDENCE_GRACE_MS;
    return now > lastUseful && now - lastUseful <= MISSED_ALERT_MAX_AGE_MS;
  });
}
