/**
 * How long a proposer has to resubmit after a reviewer asks for changes. After this the proposal
 * is closed (and a paid fee refunded). Defaults to 60 minutes; override with
 * PROPOSAL_CHANGES_WINDOW_MINUTES (minimum 5).
 */
export const CHANGES_WINDOW_MINUTES = Math.max(5, Number(process.env.PROPOSAL_CHANGES_WINDOW_MINUTES) || 60);
export const CHANGES_WINDOW_MS = CHANGES_WINDOW_MINUTES * 60_000;

export const MIN_REVIEW_NOTE_LENGTH = 10;
export const MAX_REVIEW_NOTE_LENGTH = 500;
