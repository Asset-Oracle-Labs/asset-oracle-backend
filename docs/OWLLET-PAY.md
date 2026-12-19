# Owllet Pay: Add money and Cash out

Users on BNB Smart Chain and Base can turn naira into USDT in their own wallet (Add money), or USDT into naira in
their own bank (Cash out), without leaving the site. Owllet's widget opens in a panel on the site and does the email
code, KYC, bank transfer and payout. Asset Oracle never holds the money: Add money always pays out to the signed-in
wallet, and bank details are typed into Owllet's widget, never sent to or stored by this backend.

Asset Chain isn't supported by Owllet yet; the site asks Asset Chain users to switch network.

## Settings (mainnet backend on Render)

| Name | Value |
| --- | --- |
| `OWLLET_SECRET_KEY` | Live secret key, starts `ow_sk_live_` (server only, never in the site's build) |
| `OWLLET_PUBLISHABLE_KEY` | Live publishable key, starts `ow_pk_live_` |
| `OWLLET_WEBHOOK_SECRET` | The webhook signing secret from Owllet's Integration Studio |
| `OWLLET_API_URL` | Optional. Defaults to `https://core.owlletapp.com` |

The site shows Add money and Cash out as soon as all three are set and the backend restarts. Until then it shows nothing.

## In Owllet's dashboard (partner.owlletpay.com, Integration Studio)

- Payment Configuration → allowed domains: `https://assetoracleapp.xyz` and `https://www.assetoracleapp.xyz`.
- Webhooks: `https://<mainnet backend address>/api/owllet/webhook`, then copy the signing secret into `OWLLET_WEBHOOK_SECRET`.
- Partner markup: 0 (Owllet's own fee is 0.5%).

## How it works

- `GET /api/owllet/config` tells the site whether it's available and on which chains.
- `POST /api/owllet/sessions/session` (signed-in wallet) creates an Owllet session: `widget_onramp` paying USDT to the
  wallet, or `widget_offramp` with refunds to the wallet. Network `evm:56` or `evm:8453`, asset `USDT`, currency `NGN`.
- `POST /api/owllet/webhook` checks Owllet's HMAC signature (5-minute window), records each event once, then reads the
  session from Owllet and stores its status, amounts and transaction for support. Reviews and post-settlement
  problems are sent to the admin Telegram chat.
- `POST /api/owllet/admin/sessions` (owner) lists recent sessions for support.
