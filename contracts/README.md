# Asset Oracle Contracts

This workspace is isolated under `contracts/` so the existing frontend and API package manifests remain unchanged.

## Current scope

- Solidity 0.8.28, OpenZeppelin access control, SafeERC20 and reentrancy protection.
- **Stablecoin allowlist:** the contract accepts only USDC, USDT, and cNGN. The initial Enugu testnet deployment enables USDC only at `0xc33741fddEBeA854d265db6F9707900Efb0211a2`; USDT and cNGN remain disabled until their Enugu token addresses and decimals are independently verified and configured. Stablecoin configuration locks when the first market is created, so any additional approved token must be verified and configured before the first market. No other token can be enabled.
- Separate manual market-creator and automated market-creator roles, plus three validator seats configured before the first market. **Automated markets resolve on 1 validator vote; manual markets need 2 matching votes (outcome and evidence hash); disputes always need 2 matching votes.** A seat can be replaced by the owner, applied 48 hours after it is announced; votes are counted per seat, and the validator fee goes to the wallets that actually cast the deciding votes. The legacy oracle-resolver role remains for compatibility but does not authorize outcome resolution.
- **Version 4 (`AssetOracleMarketManagerV4.sol`, mainnet):** a market pays out only if both YES and NO have stakes (owner-adjustable per-side minimum, 0 by default). Otherwise closing it makes it refundable in full, trading fee included, and anyone (including the bot) can send the refunds. The 1% trading fee is held until the market closes with both sides. The testnet contract is version 3 and keeps its previous behaviour.
- Binary YES/NO stakes held in contract escrow.
- All transaction-fee revenue (1%) is charged separately from the user's stake and goes to Treasury (in version 4, once the market closes with both sides), including any allocation previously described as market incentives. Successful-settlement fees are 10%, split 15% to the validator reward pool and 85% to Treasury. The split applies to the settlement fee, not the separate no-winner refund policy.
- Invalid/cancelled markets have a 0% settlement fee and allow users to recover their net stake. Anyone can close a market once its staking deadline has passed, preventing abandoned open markets from trapping participant funds; before the deadline, closure is rejected.
- **No-winner policy (version 3 only; version 4 refunds one-sided markets in full instead, so this path cannot be reached):** refund 75% of each participant's net stake and retain 25% of the market's total net stake for Treasury. The Validator Reward Pool receives nothing from a no-winner market. After every participant claims, any leftover token-unit rounding remainder is also sent to Treasury.
- Resolution evidence hash and a challenge window are recorded before finalization.
- A valid participant dispute enters arbitration and does not immediately unlock refunds. Two of the three configured validators must agree on the replacement outcome and evidence hash, which restarts the challenge window. If arbitration is not completed within seven days, anyone can unlock participant refunds.
- Successful settlements count unique participants and their claims. Once every participant claims, any rounding remainder after user payouts and the 10% settlement fee is sent to Treasury and emitted as `SettlementDustSwept`. Non-participants cannot call `claim` to affect this accounting. There is deliberately no expiry that forfeits an unclaimed participant payout: if any participant does not claim, their owed payout remains in escrow and final rounding-dust sweeping waits until all participants claim.
- The testnet validators are: validator 1 `0x3d3724d20d9d5db5a40819869057b37465a0c67d` (also the testnet owner), validator 2 `0xb94185491c78e7331c5d53e9b0df74970b3c9b8a`, validator 3 `0xb23c61d8506d1cfbc27d56834e6d684b8ee24f01`. Mainnet uses the same three validators with a separate MPCVault owner.

## Secure Enugu deployment model

The deployment script uses a **dedicated deployment wallet** as temporary contract owner and separately configures a dedicated automation wallet with both manual and automated market publication roles. It configures the approved USDC token, fixed validator roster, resolver and optional creators, verifies the configuration with read-only contract calls, then transfers ownership to the confirmed main owner wallet `0x3d3724d20d9d5db5a40819869057b37465a0c67d`. It checks that the main owner has admin, market-creator, automated-market-creator and resolver roles; the dedicated automation wallet has both publication roles; and the temporary deployer has lost all operational roles.

The GitHub deployment workflow is manual-only, restricted to `main`, and requires the explicit `confirm_new_contract_deployment=true` dispatch input. It requires a clean `npm audit --audit-level=critical` (testnet), then compiles and runs the contract test suite before broadcasting. Mainnet deploys run `scripts/audit-gate.mjs` first (automatically, via `predeploy:mainnet`): any high or critical advisory blocks the deploy unless it is listed in `contracts/audit-exceptions.json` with a reason and a review date. Configure `AUTOMATION_WALLET_ADDRESS` as an environment variable in the `enugu-testnet-deploy` GitHub Environment and keep `ENUGU_DEPLOYER_PRIVATE_KEY` as an environment secret. Do not run the workflow until the integration PR is merged and the deployment gate is approved.

- `DEPLOYER_PRIVATE_KEY` must belong to a dedicated, low-balance Enugu testnet deployment wallet, **not** the main owner wallet.
- Never put a private key or recovery phrase in source code, chat, a committed file, CI logs, or an ordinary repository secret.
- Keep the deployment wallet key outside source control, in a protected local/ephemeral environment. Do not put the main owner key into GitHub Actions secrets. Avoid running unreviewed workflow code with any signing key available.
- Keep control of the temporary deployer key until final ownership and role checks have passed. If the script fails after contract creation but before ownership transfer, that wallet remains owner and may be required for recovery.
- A deployment is not authorized merely because this script exists. Compile, test, inspect the exact parameters and transaction implications, then obtain explicit approval before any on-chain deployment.
- After deployment, set `ASSET_ORACLE_MARKET_MANAGER_ADDRESS` only to the independently verified new address and set `AUTOMATION_WALLET_ADDRESS` to the dedicated worker wallet. Run `npm run preflight:enugu`. The read-only preflight checks chain ID, token bytecode/decimals, exact manager runtime bytecode, owner, Treasury, validator pool, USDC configuration, all three validators, both automation wallet roles, and the 1% transaction fee charged in addition to stake, a settlement fee not exceeding 10%, and a 15% validator / 85% Treasury split of the settlement fee.

## Asset Chain mainnet (prepared, not deployed)

Mainnet is a **separate deployment** of the manager (version 4), configured with **USDT only** (`0x26E490d30e73c36800788DC6d6315946C4BbEa24`, Stablecoin enum `1`); USDC and cNGN stay disabled. Treasury, validator reward pool and the three validators are the same wallets as Enugu; the owner is a new MPCVault 2-of-3 wallet that must be pinned in `scripts/mainnet-config.ts` (the scripts refuse until it is). USDT decimals are always read on-chain. Policy lives in `docs/MAINNET-READINESS-GATE.md`.

The mainnet proposal fee uses `ProposalFeeEscrow.sol`, which sets `PROPOSAL_FEE = 10 * 10**decimals` from the token at deployment. `ManualProposalFeeEscrow.sol` is intentionally unchanged because `preflight:enugu` verifies the live testnet escrow byte for byte against it. Both escrows expose the same `usdc()`, `treasury()`, `PROPOSAL_FEE()` and events, so the backend verifies either with one ABI.

| Step | Command | Sends transactions? |
| --- | --- | --- |
| Read-only checks (before and after deployment) | `npm run preflight:mainnet` | No |
| Deploy manager | `MAINNET_DEPLOY_CONFIRM=deploy-to-asset-chain-mainnet-42420 npm run deploy:mainnet` | Yes |
| Deploy proposal escrow | `MAINNET_DEPLOY_CONFIRM=deploy-to-asset-chain-mainnet-42420 npm run deploy:proposal-escrow:mainnet` | Yes |

The deploy scripts refuse to run on any chain other than 42420 and without `MAINNET_DEPLOY_CONFIRM` set for that run. The hardhat network is `assetchain` and uses `ASSET_CHAIN_MAINNET_RPC_URL`, separate from the Enugu `ASSET_CHAIN_RPC_URL`. The review items below (audit, validator-roster rotation) still apply before real funds are involved.

## Critical review items before deployment

Not yet externally audited. An internal read-only review (November 2026) found no critical exploit; its findings AO-01 to AO-08 are addressed in version 4 and the bot. An external audit of the exact commit to be deployed is still required. Remaining review items include broader insolvency/accounting invariants, no-winner edge cases across larger participant sets, reentrancy, and role coverage. A matching evidence hash proves only that validators submitted identical bytes, not that the underlying source is truthful. Require public evidence, independent review, and a security audit before real-value deployment.

**Never deploy with real funds.** Confirm the official Asset Chain Enugu testnet USDC contract and its decimals before deployment. Do not guess token addresses or use mainnet tokens. Do not commit private keys. Network defaults: Enugu RPC `https://enugu-rpc.assetchain.org`, chain ID `42421`.

## Local use

From the `contracts/` directory:

```sh
npm install
npm test
npm run compile
```

Deployment is intentionally not automatic. Verify the USDC contract, owner, Treasury, validator reward pool, and resolver addresses before running the deployment script.
