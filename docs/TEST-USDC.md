# Asset Oracle Test USDC (tUSDC) on testnet

Asset Chain's test USDC is hard for testers to get, so testnet moves to our own token: **Asset Oracle Test USDC
(tUSDC)**, 6 decimals, worth nothing. Any wallet claims **100 tUSDC once every 24 hours** from the site (or by calling
`claim()`). The contract has no owner and no admin, and refuses to deploy on mainnet. Mainnet keeps real USDT.

## Switch-over (owner runs each step)

All runs are in GitHub → Actions, on `main`. The deployer wallet (`ENUGU_DEPLOYER_PRIVATE_KEY`) pays the gas: keep
about 1 testnet RWA in it (faucet.assetchain.org). The Test USDC run prints its address and stops if it is short.

1. **Deploy Asset Oracle Test USDC (testnet)**, confirm `deploy-test-usdc`. Note the tUSDC address.
2. **Deploy Asset Oracle Verify + Markets V5**, validators = the 5 testnet validator wallets
   (README → Operations), `test_usdc` = the tUSDC address, confirm `deploy-verify-v5`. Note both addresses and the
   Markets block.
3. On the site, **Admin → Accept ownership**: paste the new Markets V5 address, accept; then the new Verify, accept.
4. **Deploy Asset Oracle Quick Rounds**, network `enugu`, once for each asset (BTC, ETH, GOLD, SOL, BNB), operator = the
   Quick Rounds bot `0x70431659dac1d538ccf8f7402c43e272bd2c458b`, `test_usdc` = the tUSDC address, confirm
   `deploy-quick-rounds`. Note each address and block.
5. **Deploy proposal fee escrow (testnet)**, `test_usdc` = the tUSDC address, confirm `deploy-proposal-escrow`. Note
   the escrow address. Then on the site, **Admin → Bot refund setup**, allow the bot on the new escrow.
6. Render, **both** the testnet backend (web) and the testnet bot service, Environment:
   - `TESTNET_FEE_TOKEN_ADDRESS` = tUSDC address
   - `ASSET_ORACLE_TESTNET_PAID_SUBMISSION_ESCROW_ADDRESS` = new escrow
   - `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` = new Markets V5
   - `ASSET_ORACLE_INDEXER_START_BLOCK` = the Markets V5 block
   - `QUICK_ROUNDS_ADDRESS` (BTC), `QUICK_ROUNDS_ETH_ADDRESS`, `QUICK_ROUNDS_GOLD_ADDRESS`, `QUICK_ROUNDS_SOL_ADDRESS`, `QUICK_ROUNDS_BNB_ADDRESS`, `QUICK_ROUNDS_ZEC_ADDRESS`, `QUICK_ROUNDS_HYPE_ADDRESS`, `QUICK_ROUNDS_XRP_ADDRESS`, `QUICK_ROUNDS_PI_ADDRESS`
7. Site settings (testnet build):
   - `VITE_TESTNET_FEE_TOKEN_ADDRESS` = tUSDC address
   - `VITE_TESTNET_PROPOSAL_ESCROW_ADDRESS` = new escrow
   - `VITE_TESTNET_MARKET_MANAGER_ADDRESS` = new Markets V5
   - `VITE_TESTNET_QUICK_ROUNDS_ADDRESS` / `_START_BLOCK`, and the `ETH_`, `GOLD_`, `SOL_`, `BNB_` versions
8. Check with **Testnet diagnostics (read-only)**, then post the announcement.

## What stays

Validators, the bot keys, the treasury and all wallets stay the same. Points, badges and the leaderboard are tied to
wallets and carry on. Old Quick Rounds stop once the bot points at the new contracts; a round left open is refunded by
the contract.

**Old markets:** the bot and validators only follow one markets contract. Do step 6 when the old contract has no open
markets. If some are still open, the owner can cancel them first in **Admin → Contract owner** (everyone gets a full
refund); otherwise they only refund themselves after 30 days.
