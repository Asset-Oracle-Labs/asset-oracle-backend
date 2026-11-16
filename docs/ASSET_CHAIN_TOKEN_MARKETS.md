# Asset Chain token markets

Markets about tokens on Asset Chain use the `assetchain` data source (category Digital Assets, shown on the Regional Tokens sub-tab). They follow the normal route: generate, approve, publish, evidence, validator vote, challenge, finalize.

## Metrics

- `transfers_24h`: number of ERC-20 `Transfer` events from the token contract in the 24 hours up to the observation time.
- `total_supply`: the token's total supply (in whole tokens) at the end block.

## How the number is fixed

The 24-hour window is defined by block numbers: the last block at or before the observation time, and the last block at or before 24 hours earlier. The observation must be at least 5 blocks behind the chain head. Anyone repeating the lookup gets the same number, and the evidence stores the start and end block and their times.

Events are requested by the standard `Transfer(address,address,uint256)` signature, in block ranges that shrink automatically if the RPC refuses a large range.

## Configuration

- `ASSET_CHAIN_MAINNET_RPC_URL` (optional): read-only RPC. Default `https://mainnet-rpc.assetchain.org`. This is separate from the network the service itself runs on, so mainnet tokens can be used while the platform is on testnet.

## Templates

See `docs/market-generation-templates.asset-chain.example.json`. A template needs `sourceId: "assetchain"`, `metric`, `targetMode: "percent_from_spot"` and `query.tokenAddress` (plus `query.chain`). Add `query.tokenSymbol` to make the contract prove its identity: if the contract reports a different symbol, no market is generated and no evidence is recorded.

A token with no transfers in the last 24 hours cannot get a target (the target is set from the current count), so inactive tokens are skipped automatically.
