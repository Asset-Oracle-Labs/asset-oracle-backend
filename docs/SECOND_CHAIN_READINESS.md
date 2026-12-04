# Second-chain readiness

Asset Oracle runs on Asset Chain. This change only **prepares** a move or an extra chain; nothing is deployed and no
other chain is connected. With none of the variables below set (today), every service behaves exactly as before.

## How it works

Each deployment (one backend, one bot, one site) still serves one chain. `NETWORK` (`testnet` or `mainnet`) keeps
deciding behaviour: fees, validator rules and safety checks. The `CUSTOM_CHAIN_*` variables only swap the chain
underneath: its ID, RPC, explorer, gas token and stablecoin.

If any `CUSTOM_CHAIN_*` variable is set, all the required ones must be set, or the service refuses to start.
Asset Chain IDs (42420, 42421) are refused as custom chains.

## Backend and bot (Render Environment, both services)

| Variable | Example | Required |
| --- | --- | --- |
| `CUSTOM_CHAIN_ID` | `8453` | yes |
| `CUSTOM_CHAIN_NAME` | `Base` | yes |
| `CUSTOM_CHAIN_RPC_URL` | `https://…` | yes |
| `CUSTOM_CHAIN_EXPLORER_URL` | `https://…` | yes |
| `CUSTOM_CHAIN_FEE_TOKEN_ADDRESS` | the chain's USDT or USDC | yes |
| `CUSTOM_CHAIN_FEE_TOKEN_SYMBOL` | `USDT` or `USDC` | yes |
| `CUSTOM_CHAIN_SITE_URLS` | the site address(es), comma-separated | yes |
| `CUSTOM_CHAIN_NATIVE_SYMBOL` | `ETH`, `BNB` … (default `ETH`) | no |
| `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` | the manager deployed on that chain | yes |
| `ASSET_ORACLE_INDEXER_START_BLOCK` | the manager's deployment block | yes (backend) |

`ASSET_CHAIN_RPC_URL` is ignored on a custom chain, so a leftover Asset Chain RPC can never be used by mistake.
Remove `ASSET_CHAIN_ID` (or set it to the new chain ID) on a custom mainnet service.

## Site (build variables)

`VITE_CUSTOM_CHAIN_ID`, `VITE_CUSTOM_CHAIN_NAME`, `VITE_CUSTOM_CHAIN_RPC_URL`, `VITE_CUSTOM_CHAIN_EXPLORER_URL`,
`VITE_CUSTOM_CHAIN_FEE_TOKEN_ADDRESS`, `VITE_CUSTOM_CHAIN_FEE_TOKEN_SYMBOL`, `VITE_CUSTOM_CHAIN_SITE_URL` (all required
together), plus optional `VITE_CUSTOM_CHAIN_NATIVE_SYMBOL` and `VITE_CUSTOM_CHAIN_LOGO`. The build fails if the set is
incomplete. The contract addresses use the usual `VITE_*_ADDRESS` variables.

## Contracts

`contracts/hardhat.config.ts` adds a `custom` network when `CUSTOM_CHAIN_ID` and `CUSTOM_CHAIN_RPC_URL` are set
(explorer verification with `CUSTOM_CHAIN_EXPLORER_API_URL` and `CUSTOM_CHAIN_EXPLORER_API_KEY`).

## Still to do once a chain is chosen (owner decision)

1. A deploy configuration for that chain (wallets, stablecoin, validators), modelled on `contracts/scripts/mainnet-config.ts`, then the deploy with the owner's confirmation.
2. Separate Render services, database and site for that chain.
3. Wording: some site text still says "Asset Chain"; review it for that site.
4. Asset Chain data stays on Asset Chain: AssetClaw, SHALOM markets and the points booster (SHALOM / Genesis NFT) keep reading Asset Chain.
5. Owllet Pay "Add money / Cash out" can be added on a chain Owllet supports.
