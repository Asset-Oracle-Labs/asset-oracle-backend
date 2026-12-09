import { Router } from "express";
import { decodeFunctionData, getAddress, isAddress, type Address } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { getHumanValidatorNumber } from "../services/adminAuth.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { NETWORK } from "../config/network.js";
import { createEvmPublicClient } from "../config/chainRegistry.js";
import { resolveValidatorEvidenceChain } from "../services/validatorEvidenceChain.js";
import { listValidatorSourceLinks, recordValidatorSourceLink } from "../services/validatorEvidenceStore.js";
import { evidenceHashAccepted } from "../services/validatorEvidenceVerification.js";
import { database } from "../config/database.js";

const router = Router();
const voteAbi = [{ type: "function", name: "resolveMarket", stateMutability: "nonpayable", inputs: [{ name: "marketId", type: "uint256" }, { name: "outcome", type: "uint8" }, { name: "evidenceHash", type: "bytes32" }], outputs: [] }] as const;
const managerAbi = [{
  type: "function", name: "hasVoted", stateMutability: "view",
  inputs: [{ name: "marketId", type: "uint256" }, { name: "validator", type: "address" }],
  outputs: [{ name: "", type: "bool" }],
}, {
  type: "function", name: "isValidator", stateMutability: "view",
  inputs: [{ name: "account", type: "address" }], outputs: [{ name: "", type: "bool" }],
}, {
  type: "function", name: "verify", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address" }],
}, {
  type: "function", name: "verifyQuestionId", stateMutability: "view",
  inputs: [{ name: "marketId", type: "uint256" }], outputs: [{ name: "", type: "uint256" }],
}] as const;
/** Markets V5: validators vote on Asset Oracle Verify, which this route then checks instead of the market contract. */
const verifyVoteAbi = [{ type: "function", name: "vote", stateMutability: "nonpayable", inputs: [{ name: "questionId", type: "uint256" }, { name: "outcome", type: "uint8" }, { name: "evidenceHash", type: "bytes32" }], outputs: [] }] as const;
const verifyAbi = [{
  type: "function", name: "hasVoted", stateMutability: "view",
  inputs: [{ name: "questionId", type: "uint256" }, { name: "disputeRound", type: "bool" }, { name: "account", type: "address" }],
  outputs: [{ name: "", type: "bool" }],
}] as const;

/** The Verify contract behind a version 5 manager, or null for older managers (no verify()). Read once. */
const verifyAddressCache = new Map<string, Promise<Address | null>>();
function verifyAddressOf(manager: Address, chainId: number, client: ReturnType<typeof createEvmPublicClient>): Promise<Address | null> {
  const key = chainId + ":" + manager.toLowerCase();
  let pending = verifyAddressCache.get(key);
  if (!pending) {
    pending = client.readContract({ address: manager, abi: managerAbi, functionName: "verify" })
      .then((value) => getAddress(value), () => null);
    verifyAddressCache.set(key, pending);
  }
  return pending;
}

function managerFor(chain: { chainId: number; contracts: { marketManager?: Address } }): Address | null {
  const configured = chain.contracts.marketManager
    ?? (chain.chainId === NETWORK.chainId ? CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS : undefined);
  return configured && isAddress(configured) ? getAddress(configured) : null;
}

router.use((req, res, next) => {
  try {
    res.locals.verifyChain = resolveValidatorEvidenceChain({ query: req.query, body: req.body, header: req.header("x-chain-id") });
    return next();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid chain selection.";
    return res.status(400).json({ error: message, code: "INVALID_CHAIN_SELECTION" });
  }
});

async function isConfiguredNetworkRpc(client: ReturnType<typeof createEvmPublicClient>, chainId: number): Promise<boolean> {
  return Number(await client.getChainId()) === chainId;
}

function sessionToken(req: import("express").Request): string {
  return bearerToken(req.header("authorization"));
}

const addressSchema = z.string().refine(isAddress, "Invalid wallet address");
const marketIdSchema = z.string().regex(/^[1-9][0-9]*$/).max(78);
const urlSchema = z.string().trim().url().max(2048).refine((value) => {
  try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:"; }
  catch { return false; }
}, "Source must be an HTTP or HTTPS URL");

router.get("/:marketId", async (req, res, next) => {
  try {
    const parsed = z.object({
      marketId: marketIdSchema,
      managerAddress: addressSchema,
    }).safeParse({ marketId: req.params.marketId, managerAddress: req.query.managerAddress });
    if (!parsed.success) return res.status(400).json({ error: "A valid market ID and manager address are required." });
    const chain = res.locals.verifyChain.chain;
    const chainId = res.locals.verifyChain.chainId;
    const managerAddress = managerFor(chain);
    if (!managerAddress) return res.status(503).json({ error: `Market manager is not configured for ${chain.name}.` });
    if (getAddress(parsed.data.managerAddress) !== managerAddress) {
      return res.status(400).json({ error: "Unsupported market manager." });
    }
    const links = await listValidatorSourceLinks(parsed.data.marketId, managerAddress, chainId);
    return res.status(200).json({ links });
  } catch (error) { return next(error); }
});

router.post("/", async (req, res, next) => {
  try {
    const parsed = z.object({
      address: addressSchema,
      marketId: marketIdSchema,
      managerAddress: addressSchema,
      outcome: z.number().int().min(1).max(3),
      sourceUrl: urlSchema,
      transactionHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
      // Official-figure markets: the number read on the publisher's page (optional; feeds Verified African Indicators).
      figure: z.number().finite().min(-1e15).max(1e15).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A valid market, vote outcome, source URL, transaction hash, and wallet are required." });
    const input = parsed.data;
    if (!await verifyWalletSession(sessionToken(req), input.address)) {
      return res.status(401).json({ error: "Wallet session expired. Verify your wallet again." });
    }
    const chain = res.locals.verifyChain.chain;
    const chainId = res.locals.verifyChain.chainId;
    const managerAddress = managerFor(chain);
    if (!managerAddress) return res.status(503).json({ error: `Market manager is not configured for ${chain.name}.` });
    const client = createEvmPublicClient(chainId);
    const verifyAddress = await verifyAddressOf(managerAddress, chainId, client);
    // Version 5: Verify's validators (read on-chain through the manager); older managers: the configured list.
    const validator = verifyAddress
      ? await client.readContract({ address: managerAddress, abi: managerAbi, functionName: "isValidator", args: [getAddress(input.address)] })
      : Boolean(getHumanValidatorNumber(input.address));
    if (!validator) return res.status(403).json({ error: "Only configured validators can record vote evidence." });
    if (getAddress(input.managerAddress) !== managerAddress) return res.status(400).json({ error: "Unsupported market manager." });
    if (!await isConfiguredNetworkRpc(client, chainId)) {
      return res.status(503).json({ error: `Validator evidence verification RPC does not report ${chain.name} (chain ID ${chainId}).` });
    }

    const receipt = await client.getTransactionReceipt({ hash: input.transactionHash as `0x${string}` });
    if (receipt.status !== "success") return res.status(400).json({ error: "The vote transaction did not succeed." });
    const transaction = await client.getTransaction({ hash: input.transactionHash as `0x${string}` });
    const voteTarget = verifyAddress ?? managerAddress;
    if (!transaction.to || getAddress(transaction.to) !== voteTarget || getAddress(transaction.from) !== getAddress(input.address)) {
      return res.status(400).json({ error: "The transaction does not match this validator and market manager." });
    }
    let votedEvidenceHash: `0x${string}`;
    if (verifyAddress) {
      // Version 5: a vote on Verify for this market's question.
      const questionId = await client.readContract({ address: managerAddress, abi: managerAbi, functionName: "verifyQuestionId", args: [BigInt(input.marketId)] });
      let decodedVote;
      try { decodedVote = decodeFunctionData({ abi: verifyVoteAbi, data: transaction.input }); }
      catch { return res.status(400).json({ error: "The transaction is not a recognized validation vote." }); }
      if (questionId === 0n || decodedVote.args[0] !== questionId || Number(decodedVote.args[1]) !== input.outcome) {
        return res.status(400).json({ error: "The transaction market and outcome do not match the submitted source record." });
      }
      votedEvidenceHash = decodedVote.args[2];
    } else {
      let decoded;
      try { decoded = decodeFunctionData({ abi: voteAbi, data: transaction.input }); }
      catch { return res.status(400).json({ error: "The transaction is not a recognized validation vote." }); }
      if (decoded.functionName !== "resolveMarket" || decoded.args[0].toString() !== input.marketId || Number(decoded.args[1]) !== input.outcome) {
        return res.status(400).json({ error: "The transaction market and outcome do not match the submitted source record." });
      }
      votedEvidenceHash = decoded.args[2];
    }
    // The market's prepared evidence (if any): its fingerprint is accepted with its own link.
    const prepared = await database.query<{ source_url: string; evidence_hash: string }>(`
      SELECT r.source_url, r.evidence_hash FROM market_resolution_recommendations r
      INNER JOIN market_chain_publications cp ON cp.proposal_id = r.proposal_id
        AND cp.chain_id = r.chain_id AND lower(cp.manager_address) = lower(r.manager_address)
      WHERE r.chain_id = $1 AND lower(r.manager_address) = lower($2) AND cp.market_id = $3
      LIMIT 1
    `, [chainId, managerAddress, input.marketId]);
    const preparedEvidence = prepared.rows[0] ? { sourceUrl: prepared.rows[0].source_url, evidenceHash: prepared.rows[0].evidence_hash } : null;
    if (!evidenceHashAccepted(votedEvidenceHash, input.sourceUrl, preparedEvidence)) {
      return res.status(400).json({ error: "The on-chain evidence hash does not commit to the submitted source URL." });
    }
    const hasVoted = verifyAddress
      ? await client.readContract({
        address: verifyAddress, abi: verifyAbi, functionName: "hasVoted",
        args: [await client.readContract({ address: managerAddress, abi: managerAbi, functionName: "verifyQuestionId", args: [BigInt(input.marketId)] }), false, getAddress(input.address)],
      })
      : await client.readContract({
        address: managerAddress, abi: managerAbi, functionName: "hasVoted",
        args: [BigInt(input.marketId), getAddress(input.address)],
      });
    if (!hasVoted) return res.status(409).json({ error: "No confirmed on-chain vote was found for this validator and market." });

    const link = await recordValidatorSourceLink({
      marketId: input.marketId,
      chainId,
      managerAddress,
      validatorAddress: getAddress(input.address),
      outcome: input.outcome,
      sourceUrl: input.sourceUrl,
      figure: input.figure ?? null,
      transactionHash: input.transactionHash,
    });
    return res.status(201).json({ link });
  } catch (error) {
    if (error instanceof Error && error.message.includes("already been recorded")) {
      return res.status(409).json({ error: error.message });
    }
    return next(error);
  }
});

export default router;
