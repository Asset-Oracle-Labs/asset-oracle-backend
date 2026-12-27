# Match Cards on Asset Chain mainnet

Match Cards is the one testnet contract not yet on mainnet. This run adds it next to the set deployed on 26 Dec 2026.

## What the run does

Workflow **Deploy Match Cards (Asset Chain mainnet)**, manual, main branch only, confirmation phrase
`deploy-match-cards-to-asset-chain-42420`, environment `asset-chain-next-deploy` (secret `NEXT_DEPLOYER_PRIVATE_KEY`, a
fresh deployer key that holds only gas; add it again if it was deleted after the 26 Dec deploy).

1. Runs the dependency audit gate and every contract test.
2. Reads the live set back and stops if anything differs: timelock `0xB49a0805c190D8d10837db9935815fCf7Be054b5` with the
   owner wallet as admin, Verify V2 `0xf0DB0862885b34D392fAE9230c2DaCdCE31629D8` owned by the timelock with its validators,
   Markets V7 `0x2a6f4131c498A9ab0d87f282cAD0d09Ac155D8Be` using that Verify.
3. Deploys `AssetOracleMatchCards` with the mainnet fees: 2% on staking, 5% of the losing stakes (fixed for the contract's life).
4. Enables USDT with Markets V7's minimum stake (2) and dispute bond (5), lets the mainnet bot wallet open cards, and offers
   ownership to the timelock. Reads all of it back.
5. Saves the address and the exact owner calls in the run's `match-cards-mainnet` artifact.

## Owner steps after the run (owner wallet, on the timelock)

1. `acceptOwnerships([<cards>])`: takes effect at once.
2. `schedule(<Verify V2>, setRequester(<cards>, true), <salt>)` now, then `execute` the same call 48 hours later. Until then
   cards can be opened but their questions can't be sent to Verify, so keep the mainnet bot's `MATCH_CARDS_ADDRESS` unset.

## After that

Set `MATCH_CARDS_ADDRESS` on the mainnet bot and backend, and turn the cards on for mainnet in the site. Those are separate changes.

The readiness gate still applies: an external audit of the exact commit, and confirmation that the sports data plans allow
commercial use.
