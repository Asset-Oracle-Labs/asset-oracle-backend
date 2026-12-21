# Usernames and personal referral codes

Owner's decision, 21 Dec 2026. Right after a wallet connects, the site shows one setup page that can't be skipped.
It shows once per wallet; after saving, later visits go straight in.

## The setup page

- **Username:** 3 to 15 letters, numbers or underscores. Unique, capitals ignored ("Chidi" and "chidi" are one name).
  It can be changed once every 30 days. Leaderboards show just the username, with no @ and no wallet address.
- **Referral code:** 5 to 8 letters or numbers, such as CHIDI or CHIDI24. Unique, capitals ignored, fixed once set.
  Team wallets (owner, validators, market creators, Support admins) don't get one, as before.
- **Who referred you:** filled in from a referral link, or typed. Optional.
- **18+ confirmation:** mainnet only. The time is kept in `wallet_profiles.adult_confirmed_at`.
- Team-like names (admin, support, official, assetoracle and others in `services/profileRules.ts`) are blocked for
  both, so nobody can pose as the team. The owner wallet may use them for its own username.
- A username can't be someone else's code, and a code can't be someone else's username.
- Saving needs the site's usual free wallet sign-in (no transaction, no fee), so nobody can claim a name for another
  wallet.

## Referral codes and links

- A personal code sits beside the wallet's original random link code. Both codes find the same person, so links
  shared before this change keep working. New links use the personal code: `/referrals?ref=CHIDI`.
- `referral_attributions.referral_code` keeps recording the original link code, so reports and the flagged list work
  as before.
- Who referred you is set once and never changed. It can be added (setup page, a link, or the box on the Referrals
  page) only before the wallet's first prediction and within 7 days of setting up. A referral earns its 20 points when
  the invited wallet's first prediction settles, so adding one after a prediction would pay for a prediction already
  made.

## API

- `GET /api/profiles/:address`: username, referral code, `needsSetup`, `canAddReferrer`, `addReferrerUntil`.
- `GET /api/profiles/check?username=&code=&referrer=&address=`: free or taken, for the live check while typing.
- `POST /api/profiles/setup/session`: save the setup page (wallet session needed).
- `POST /api/profiles/username/session`: change the username (once every 30 days).
- `GET /api/referrals/me/session` now also returns `username`, `referredBy`, `canAddReferrer`, `addReferrerUntil`
  and `addReferrerClosedReason`.
- Leaderboard rows (`/api/referrals/*-leaderboard` and the MCP leaderboard tool) carry `username` (null until set).
