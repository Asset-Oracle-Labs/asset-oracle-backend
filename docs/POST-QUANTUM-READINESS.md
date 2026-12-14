# Post-quantum readiness

Owner's request, 5 December 2026. This document lists every key and every kind of cryptography Asset Oracle uses,
how strong each is against a future quantum computer, and how each would be replaced. Review it once a year and
whenever Asset Chain, BNB Chain or Base announces quantum-safe accounts. Last reviewed 14 December 2026 (see the review
log at the end).

## What "quantum resistant" can honestly mean today

- **Everything Asset Oracle chooses itself is already quantum resistant or ready to switch**: secrets, tokens,
  fingerprints, backups and partner callbacks use 256-bit symmetric cryptography, and the backend's own connections
  offer post-quantum key exchange.
- **Wallet signatures are not, and can't be yet.** Every wallet on Asset Chain, BNB Chain and Base (users, owner,
  treasury, validators, bot) signs with ECDSA, which a large quantum computer could break. No EVM chain offers
  quantum-safe accounts yet. When they do, the runbook below moves every role without redeploying a contract.
- No one can make an EVM project fully quantum safe before its chains are. Anyone who claims otherwise is overselling.

## Summary

| Area | Uses | Quantum risk | What we do |
| --- | --- | --- | --- |
| Wallet signatures (users, owner, validators, bot) | ECDSA secp256k1 (Asset Chain, BNB Chain, Base) | **High, later** | Fixed by the chains, not by us. Be ready to move roles to quantum-safe accounts (runbook below). |
| Owner and treasury | MPCVault wallets (2-of-3 approvals) | **High, later** | MPCVault is an MPC wallet: the approvals happen off-chain and the chain sees one ordinary ECDSA address, so its key can't be swapped signer by signer. Move ownership with the contracts' two-step transfer (`Ownable2Step`) to a quantum-safe account when the chains offer one (runbook step 1). |
| Website and API connections (HTTPS) | TLS 1.3 | Low on mainnet | Cloudflare offers hybrid X25519 + ML-KEM to visitors; check the Cloudflare-to-Render link. |
| Backend's own connections (database, chain RPCs, data providers, Telegram) | TLS 1.3 from Node.js | Low | Node.js 22.20.0 and later (OpenSSL 3.5) offer hybrid X25519MLKEM768 by default; `package.json` requires it and the API logs `Post-quantum TLS: ready` at start-up. Servers that don't support it fall back to X25519. |
| Verify result signatures (partners) | ECDSA (`VERIFY_SIGNER_PRIVATE_KEY`) | High, later | Every signature and `/signer` now names its scheme (`eip712-secp256k1`), so a quantum-safe one (ML-DSA) can be added next to it without breaking partners (runbook step 7). |
| Wallet sessions | 256-bit random tokens, stored as SHA-256 hashes | Low | Strong enough (128-bit even against quantum search). |
| Sign-in nonces | 256-bit random | Low | Strong enough. |
| Partner API keys | 256-bit random (was 192), stored as SHA-256 hashes | Low | Raised to 32 bytes on 5 Dec 2026; older keys keep working. |
| Telegram link codes | 128-bit random, single use, short-lived | Low | Raised from 96 to 128 bits on 5 Dec 2026. |
| Database backups | GPG symmetric AES-256, passphrase stretched with iterated SHA-512 (checked 14 Dec 2026) | Low | Strong enough. Keep `BACKUP_PASSPHRASE` long and random (32+ characters): the passphrase is the only weak point. |
| Evidence and content fingerprints | SHA-256 | Low | Strong enough for fingerprints. |
| Referral IP fingerprints | HMAC-SHA256 | Low | Strong enough. |
| Partner callback signatures | HMAC-SHA256 per partner, header versioned `v1=` | Low | Strong enough; the version tag lets a new scheme be added later. |
| Passwords, provider keys, Telegram bot token | Secrets held by Render and GitHub | Low | Not cryptography we choose; keep them long and rotate if exposed. |

Why the symmetric items are fine: a quantum computer can only speed up guessing a secret key or hash (Grover's
search), which roughly halves its strength. A 256-bit key still leaves 128 bits, which is out of reach. Signatures and
key exchange based on elliptic curves (ECDSA, X25519) are the parts a large quantum computer could break outright.

## What is outside our control

Every wallet on Asset Chain, BNB Chain and Base signs with ECDSA, as on Ethereum. Ethereum has a post-quantum team and a roadmap
targeting 2029 for full protection (ethereum.org, pq.ethereum.org). Asset Chain is EVM-compatible and is expected to
follow; watch its announcements. BNB Chain and Base follow Ethereum's account model too. Until a chain supports quantum-safe accounts there is
nothing to switch to on that chain. Wallet apps (MetaMask, Rabby, MPCVault) and hosting (Cloudflare, Render, the
database host) also change on their own schedule.

## Migration runbook (when a chain supports quantum-safe accounts)

Do these in order, on each chain. Each step can be done without redeploying any contract.

1. **Owner.** Set up a quantum-safe owner account on that chain (for example a smart-contract wallet that checks a
   quantum-safe signature). From MPCVault call `transferOwnership(newOwner)` on every contract, then approve
   `acceptOwnership()` from the new account. The old owner keeps control until the new one accepts, so nothing is
   lost if a step fails. Update `MAINNET_OWNER` in `contracts/scripts/mainnet-config.ts` and the backend's admin wallet.
2. **Treasury and validator reward pool.** Point the fee recipients at the new quantum-safe address with the owner's
   setters, then move any balance across.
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

## Review log

- 5 December 2026: first inventory (owner's request). Partner API keys raised to 256 bits, Telegram link codes to 128.
- 14 December 2026 (owner's request): re-checked with BNB Chain and Base live. Corrected the owner and treasury rows
  (MPCVault is an MPC wallet, so it moves by ownership transfer, not by swapping signers). Backend now requires
  Node.js 22.20.0+ for post-quantum TLS and logs it at start-up. Verify signatures name their scheme. Backup
  encryption checked: AES-256 with iterated SHA-512 key stretching. No contract checks a signature with `ecrecover`;
  every contract uses two-step ownership.
