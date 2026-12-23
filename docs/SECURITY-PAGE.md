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

Results are cached for a minute.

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
