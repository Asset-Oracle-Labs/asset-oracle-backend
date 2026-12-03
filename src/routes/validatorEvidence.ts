import { Router } from "express";
import { createPublicClient, decodeFunctionData, getAddress, http, isAddress } from "viem";
import { z } from "zod";
import { bearerToken, verifyWalletSession } from "../services/walletAuth.js";
import { getHumanValidatorNumber } from "../services/adminAuth.js";
import { CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS } from "../config/assetOracle.js";
import { NETWORK, getRpcUrl } from "../config/network.js";
import { listValidatorSourceLinks, recordValidatorSourceLink } from "../services/validatorEvidenceStore.js";
import { evidenceHashAccepted } from "../services/validatorEvidenceVerification.js";
import { database } from "../config/database.js";

const router = Router();
const managerAddress = CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS && isAddress(CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS)
  ? getAddress(CURRENT_ASSET_ORACLE_MARKET_MANAGER_ADDRESS)
  : null;
const rpcUrl = getRpcUrl();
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
let verifyAddressCache: Promise<`0x${string}` | null> | null = null;
function verifyAddressOf(manager: `0x${string}`): Promise<`0x${string}` | null> {
  verifyAddressCache ??= client.readContract({ address: manager, abi: managerAbi, functionName: "verify" })
    .then((value) => getAddress(value), () => null);
  return verifyAddressCache;
}
const client = createPublicClient({ transport: http(rpcUrl) });

async function isConfiguredNetworkRpc(): Promise<boolean> {
  return Number(await client.getChainId()) === NETWORK.chainId;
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
    if (!managerAddress) return res.status(503).json({ error: `${NETWORK.label} market manager is not configured until deployment verification is complete.` });
    if (getAddress(parsed.data.managerAddress) !== managerAddress) {
      return res.status(400).json({ error: "Unsupported market manager." });
    }
    const links = await listValidatorSourceLinks(parsed.data.marketId, managerAddress);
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
    if (!managerAddress) return res.status(503).json({ error: `${NETWORK.label} market manager is not configured until deployment verification is complete.` });
    const verifyAddress = await verifyAddressOf(managerAddress);
    // Version 5: Verify's validators (read on-chain through the manager); older managers: the configured list.
    const validator = verifyAddress
      ? await client.readContract({ address: managerAddress, abi: managerAbi, functionName: "isValidator", args: [getAddress(input.address)] })
      : Boolean(getHumanValidatorNumber(input.address));
    if (!validator) return res.status(403).json({ error: "Only configured validators can record vote evidence." });
    if (getAddress(input.managerAddress) !== managerAddress) return res.status(400).json({ error: "Unsupported market manager." });
    if (!await isConfiguredNetworkRpc()) {
      return res.status(503).json({ error: `Validator evidence verification RPC is not ${NETWORK.label} (chain ID ${NETWORK.chainId}).` });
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
      INNER JOIN market_proposals p ON p.id = r.proposal_id
      WHERE p.onchain_market_id::text = $1 AND lower(p.onchain_manager_address) = lower($2)
      LIMIT 1
    `, [input.marketId, managerAddress]);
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
