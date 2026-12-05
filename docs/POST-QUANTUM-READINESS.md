# Post-quantum readiness

Owner's request, 5 December 2026. This document lists every key and every kind of cryptography Asset Oracle uses,
how strong each is against a future quantum computer, and how each would be replaced. Review it once a year and
whenever Asset Chain announces quantum-safe accounts.

## Summary

| Area | Uses | Quantum risk | What we do |
| --- | --- | --- | --- |
| Wallet signatures (users, owner, validators, bot) | ECDSA secp256k1 (Asset Chain / EVM) | **High, later** | Fixed by the chain, not by us. Be ready to move roles to quantum-safe accounts (runbook below). |
| Owner and treasury | Multi-signature wallet (owner's setup) | Medium | Already multi-sig: its signers can be swapped one by one when quantum-safe signers exist. |
| Website and API connections (HTTPS) | TLS 1.3 | Low on mainnet | Cloudflare offers hybrid X25519 + ML-KEM to visitors; check the Cloudflare-to-Render link before mainnet. |
| Verify result signatures (partners) | ECDSA (`VERIFY_SIGNER_PRIVATE_KEY`) | High, later | Add a second, quantum-safe signature next to the current one when partners can check it (see below). |
| Wallet sessions | 256-bit random tokens, stored as SHA-256 hashes | Low | Strong enough (128-bit even against quantum search). |
| Sign-in nonces | 256-bit random | Low | Strong enough. |
| Partner API keys | 256-bit random (was 192), stored as SHA-256 hashes | Low | Raised to 32 bytes on 5 Dec 2026; older keys keep working. |
| Telegram link codes | 128-bit random, single use, short-lived | Low | Raised from 96 to 128 bits on 5 Dec 2026. |
| Database backups | GPG symmetric AES-256 | Low | Strong enough. Keep `BACKUP_PASSPHRASE` long and random (32+ characters). |
| Evidence and content fingerprints | SHA-256 | Low | Strong enough for fingerprints. |
| Referral IP fingerprints | HMAC-SHA256 | Low | Strong enough. |
| Passwords, provider keys, Telegram bot token | Secrets held by Render and GitHub | Low | Not cryptography we choose; keep them long and rotate if exposed. |

Why the symmetric items are fine: a quantum computer can only speed up guessing a secret key or hash (Grover's
search), which roughly halves its strength. A 256-bit key still leaves 128 bits, which is out of reach. Signatures and
key exchange based on elliptic curves (ECDSA, X25519) are the parts a large quantum computer could break outright.

## What is outside our control

Every wallet on Asset Chain signs with ECDSA, as on Ethereum. Ethereum has a post-quantum team and a roadmap
targeting 2029 for full protection (ethereum.org, pq.ethereum.org). Asset Chain is EVM-compatible and is expected to
follow; watch its announcements. Until the chain supports quantum-safe accounts there is nothing to switch to.

## Migration runbook (when Asset Chain supports quantum-safe accounts)

Do these in order. Each step can be done without redeploying any contract.

1. **Owner multi-sig signers.** In the owner multi-sig, add a quantum-safe signer, then remove one old signer, one at a
   time, until every signer is quantum-safe. The owner address on every contract stays the same.
2. **Treasury multi-sig.** Same as step 1.
3. **Validators (Asset Oracle Verify).** Validators vote from whatever address holds the seat, so a seat can be held by
   a smart-contract wallet. For each seat: the owner calls `announceValidatorReplacement(seat, newAddress)`, waits the
   48-hour notice (`VALIDATOR_REPLACEMENT_DELAY`), then anyone calls `applyValidatorReplacement(seat)`. One seat at a time keeps 3 of 5
   working throughout.
4. **Market creators (bot and owner tools).** Owner calls `setAutomatedMarketCreator(old, false)` and
   `setAutomatedMarketCreator(new, true)` (and `setMarketCreator` for people) on the Markets contract, then updates the
   bot's key in Render.
5. **Quick Rounds price recorder.** Owner calls `announceOperator(new)`, waits 48 hours, calls `applyOperatorChange()`, then updates the
   bot's key in Render.
6. **Gas wallets** (bot, operator, validators): move balances to the new addresses; keep hot wallets small.
7. **Verify signing key.** Publish the new quantum-safe public key on the Verify info endpoint next to the current one,
   sign every result with both for a transition period (at least 90 days), then retire the ECDSA key.
8. **Users.** Their wallets (MetaMask, Rabby and others) handle their own migration. Our site needs nothing beyond the
   wallet library update that adds the new account type; positions stay on the contracts.

If a contract ever needs a quantum-safe check inside it (for example verifying a signature on-chain), that is a
new contract version and goes through an audit first.

## Next contract version (after the audit)

- Keep every role address-based (already true), so smart-contract wallets work in every role.
- Avoid `ecrecover`-only signature checks; if a contract must check a signature, also accept ERC-1271 (smart-contract
  wallet) signatures, so quantum-safe wallets work without another redeploy.

## Mainnet checks (added to MAINNET-READINESS-GATE.md)

- Cloudflare: confirm visitors get hybrid X25519MLKEM768 (Cloudflare Radar's per-domain check) and see whether the
  Cloudflare-to-Render connection uses it; if not, consider a Cloudflare Tunnel, which uses post-quantum key agreement.
- `BACKUP_PASSPHRASE`, `VERIFY_SIGNER_PRIVATE_KEY` and wallet session settings reviewed against this document.
- Re-read Asset Chain's and Ethereum's post-quantum plans.
