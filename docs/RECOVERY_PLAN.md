# Recovery plan

What to do if the server, the database or a key is lost. Keep this file current; read it once a quarter.

## What protects us

| Part | Protection |
| --- | --- |
| Smart contracts and every stake, result and payout | On Asset Chain. Nothing we host can lose them. |
| Database (markets, proposals, validator notes, API keys, referrals) | Render's daily point-in-time recovery on paid Postgres (3 days on the Hobby workspace), plus our weekly encrypted backup, stored as release files in a separate private GitHub repository (newest 13 kept). |
| Backend and bot code | GitHub (`Asset-Oracle-Labs/asset-oracle-backend`). Render rebuilds from it. |
| Website | GitHub (`Asset-Oracle-Labs/asset-oracle`); Cloudflare (mainnet) and Render (testnet) rebuild from it. |
| Settings and keys | Render → Environment, GitHub environment secrets, and your password manager. Never in chat or in the code. |
| Owner wallet | MPCVault. Recovery follows MPCVault's own process. |

## Weekly checks (5 minutes)

1. GitHub → Actions → **Database backup**: last Sunday's run is green for each network that is switched on.
2. Telegram: the daily summary arrived every evening, and no 🛑 or ⏰ alert is left unanswered.
3. Admin → Health: every bot job ran recently; every wallet has more than 7 days of gas.

## Restore test (one press)

GitHub → Actions → **Database restore test** → **Run workflow**, pick the network, press the green button. It
loads the newest weekly backup into a throwaway database inside GitHub and reports the tables and rows that came back.
Green means the backup can be restored. The live database is never touched. Run it before launch and once a quarter.

## The server is down

1. Render → the service → **Logs**. Most outages are a failed deploy: use **Rollback** to the last good deploy.
2. If Render itself is down, wait; stakes stay in the contracts and can still be claimed or refunded directly. Markets settle late, not wrongly.
3. After it is back, the bot catches up by itself (it publishes, closes and settles whatever is due).

## The database is lost or damaged

1. First choice: Render → the database → **Recovery** → restore to a moment before the problem (point-in-time recovery).
2. If that is not possible, use the latest weekly backup:
   1. GitHub → the private backup repository (the `BACKUP_PRIVATE_REPO` variable) → **Releases** → the newest
      `backup-<network>-…` release → download its `.dump.gpg` file.
   2. Decrypt it with the passphrase from your password manager:
      `gpg --decrypt asset-oracle-<network>-<date>.dump.gpg > backup.dump`
   3. Create a new empty Postgres database on Render and copy its connection string.
   4. Restore with `pg_restore` version 18 or newer (backups are made with the PostgreSQL 18 tools):
      `pg_restore --no-owner --no-privileges --dbname="<new connection string>" backup.dump`
   5. In Render → Environment, set `DATABASE_URL` to the new database and redeploy.
3. Anything after the backup (new proposals, validator notes) may need redoing. On-chain stakes and results are not
   affected; the stats indexer rebuilds its numbers from the chain.

## A key is exposed

Act at once, in this order:

1. **Bot or Quick Rounds operator key:** in Render, remove the key and stop the service. Move the wallet's RWA to a new
   wallet, give the new wallet the role on the contract from the owner wallet (MPCVault), then put the new key in Render.
2. **Gas reserve key (`GAS_TOPUP_PRIVATE_KEY`):** delete it from Render (top-ups stop), move what is left to a new
   reserve wallet, then add the new key. Its daily cap limits what could be lost.
3. **Telegram bot token:** revoke it in @BotFather, then set the new one in Render.
4. **Data provider API keys:** revoke them in the provider's dashboard and set new ones in Render.
5. **Database URL:** reset the database password in Render, then update `DATABASE_URL` everywhere it is used.
6. Write down what happened and when, and check the wallet's transactions on the explorer.

## Contacts

- Render support: dashboard → Help.
- Cloudflare: dashboard → Support.
- MPCVault: their support channel for owner-wallet recovery.
