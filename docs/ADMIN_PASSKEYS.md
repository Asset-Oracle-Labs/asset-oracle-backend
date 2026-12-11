# Owner fingerprint check (admin passkeys)

The owner admin page asks for a fingerprint, face or device PIN (a passkey) on top of the wallet signature before the
server accepts any owner action. It uses the open-source WebAuthn library `@simplewebauthn/server`; no outside
service is involved. The fingerprint or face never leaves the device: the server keeps only each device's public key.

## What it protects

- Every server route that checks a wallet session. Once the owner wallet has at least one passkey, a session of that
  wallet that has not passed a passkey check is refused with `403` and `code: "PASSKEY_REQUIRED"`. This covers the
  admin page's lists, decisions, publishing, health, fees, database, points, competition and the rest, without each
  route having to know about passkeys (see `verifyWalletSession` in `src/services/walletAuth.ts`).
- It does **not** protect on-chain transactions: contracts only check the wallet's signature.

## How the owner uses it

1. Sign in on the admin page with the owner wallet as usual.
2. Press **Add fingerprint**. The first device needs only the wallet.
3. Add a second device (another phone, a laptop or a security key) as a backup. Every later device needs a check
   with a device already added.
4. From then on, each new sign-in (owner sessions last at most 12 hours) asks for one fingerprint check before the
   server accepts owner actions.

Removing a device needs a check too, the last device can never be removed, and removing one makes every other
signed-in session confirm again.

## Recovery (every device lost)

Set this on the backend web service, then redeploy:

```
ADMIN_PASSKEY_RECOVERY_UNTIL=2026-12-12T20:00:00Z
```

The time must be at most 24 hours ahead (UTC, ending in `Z`). Until then the owner wallet alone can add a new device
and remove lost ones on the admin page. Afterwards the window closes by itself; delete the setting when done.
Recovery needs both the server settings and the owner wallet, so neither alone is enough.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `ADMIN_PASSKEY_ROLES` | `OWNER` | Wallets whose sessions need the check: `OWNER`, `MARKET_CREATOR`, `SUPPORT` (comma-separated), or `none`. |
| `ADMIN_PASSKEY_RP_ID` | page's host | A parent domain (for example `assetoracleapp.xyz`) so one passkey works on all its subdomains. |
| `ADMIN_PASSKEY_RECOVERY_UNTIL` | unset | Opens the recovery window above. |

A wallet in a listed role needs the check only after it adds its first passkey, so switching a role on never locks
anyone out. Passkeys belong to a wallet address: a new owner wallet starts with none.

## Database

Created at start-up (`initializeAdminPasskeys`, `initializeWalletAuth`); nothing existing is changed or removed:

- `admin_passkeys`: one row per device (wallet, device public key, name, site, sign counter, dates).
- `admin_passkey_challenges`: one-time requests, kept 5 minutes.
- `wallet_sessions.passkey_verified_at`: a new empty column, set when a session passes the check.

## API

All `POST`, with the wallet session (`Authorization: Bearer …`) and `{ "address": "0x…" }`:
`/api/admin/passkeys/status`, `/register/options` (`label`), `/register` (`response`), `/check/options`,
`/check` (`response`), `/remove` (`credentialId`).
