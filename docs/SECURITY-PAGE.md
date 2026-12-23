# Owner security page

Admin → Settings → Security on the site, served by `POST /api/markets/admin/security/session` (owner wallet only,
same session check as the health page). Read-only: it never sends a transaction and holds no key.

## What it shows

- **Audit findings** with their status and fix steps, the key plan and the path to mainnet sign-off, from the
  findings document below.
- **Per enabled chain in `EVM_CHAINS_JSON`:** each listed contract's owner (single key or contract), pending owner,
  pause switch and agent gateway (checked against the chain's `agentAllowance`, AUD-M3); pending Verify validator and
  Quick Rounds operator changes; disputes among the latest 60 Verify questions against the 48-hour target and the
  7-day timeout; each Quick Rounds contract's last price; and the last four posted rewards weeks, with the posted root
  compared to the one the backend calculated.
- The default chain also uses its older settings (`ASSET_ORACLE_MARKET_MANAGER_ADDRESS`, `PARLAY_ADDRESS`,
  `POSITION_EXCHANGE_ADDRESS`, `REWARDS_POT_ADDRESS`, `QUICK_ROUNDS_*_ADDRESS`) for anything the chain entry doesn't
  list. Next-release contracts a chain doesn't list yet show as "not deployed yet".

- **Blocked requests on this backend** (owner, 23 Dec 2026): counts for the last 24 hours and 7 days of
  requests for paths that don't exist (with scanner targets such as `/.env` or `/wp-admin` counted as probes),
  requests refused for sending too many (429), refused owner and admin sign-ins, and wallet sign-ins with a bad
  signature; the last 24 hours by the hour; the most-asked paths; and the busiest addresses, shown only as the start
  of a keyed hash. See `src/services/securityEvents.ts`.

Results are cached for a minute (the blocked-request counts are read fresh).

## Blocked requests

Every response passes `securityEventTap`, which counts the four kinds in memory; they are saved by the hour in
`security_events_hourly` every minute and kept 30 days. Addresses are never stored: each is replaced by an HMAC with
`SECURITY_EVENTS_IP_SALT` (else `IP_FINGERPRINT_SECRET`; with neither set, a random key for the process, so counts of
distinct addresses restart with the service). Every 15 minutes the backend checks the last full hour, and when it has
at least 200 blocked requests and five times the hourly average of the 24 hours before, it sends one alert to the
admin Telegram group.

Only the backend is counted. The site is a static site (Render on testnet, Cloudflare on mainnet); scans of the site
itself are in Cloudflare's own Security, Events page for mainnet. Showing those here too would need a read-only
Cloudflare API key, which isn't set up.

## The findings document

Read from, first match wins:

1. `SECURITY_FINDINGS_JSON` on the backend service (the whole document as JSON).
2. `config/security-findings.json` in this repository.

Both repositories are public, so anything in `config/security-findings.json` can be read by anyone. Keep the
document in `SECURITY_FINDINGS_JSON` while an audit report is confidential or a finding is open.

The format is in `docs/security-findings.example.json` and is checked when it loads
(`src/services/securityFindings.ts`): a document with a problem is not shown at all, and the page names the problem.
A finding marked `FIXED` needs `verifiedAt`, the commit at which the auditor confirmed it. `plannedChanges` lists the
ownership, validator and operator changes the owner means to make; any other pending change is flagged on the page.

## Command-line check

```
EVM_CHAINS_JSON="$(cat chains.json)" node scripts/security-readonly-check.mjs
```

Reads the same contracts with view calls only. It exits 1 when a gateway isn't set or points elsewhere once the
Agent Allowance is deployed, a listed address has no contract, or an RPC answers for another chain.
