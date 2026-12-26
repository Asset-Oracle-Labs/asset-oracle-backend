import { z } from "zod";
import { encodeFunctionData, getAddress, keccak256, stringToHex, type Address, type Hex } from "viem";
import { NETWORK } from "../config/network.js";
import { createEvmPublicClient } from "../config/chainRegistry.js";
import { database } from "../config/database.js";
import { isMarketCreatorWallet } from "../services/adminAuth.js";
import { HUMAN_VALIDATION_METRIC, HUMAN_VALIDATION_SOURCE, manualMarketProposalSchema } from "../services/marketValidation.js";
import { getPaidSubmissionConfig } from "../services/paidSubmissionConfig.js";
import { ToolError, type McpTool } from "./protocol.js";
import { actionTransaction, link } from "./actions.js";
import { readEscrowPayment } from "../services/proposalEscrowPayment.js";
import { signed, walletSchema } from "./common.js";

/**
 * Market proposals for agents: what proposing costs, a proposal checked and filled into the site's own form, and
 * taking a fee back when nobody reviewed the proposal within 14 days. Nothing here submits or pays: the person sends
 * the proposal from the form and pays the fee in their own wallet, and a reviewer still decides whether it is
 * published. Reviewing, approving and publishing stay out of the connector.
 */

/** ProposalFeeEscrow charges exactly this many whole tokens. */
export const PROPOSAL_FEE_WHOLE_TOKENS = 10;
const DECISION_NAMES = ["NONE", "PENDING", "APPROVED", "REJECTED", "RECLAIMED"] as const;

const ESCROW_ABI = [
  { type: "function", name: "proposalPayments", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ name: "payer", type: "address" }, { name: "decision", type: "uint8" }] },
  { type: "function", name: "paidAt", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ name: "", type: "uint64" }] },
  { type: "function", name: "REVIEW_TIMEOUT", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint64" }] },
  { type: "function", name: "reclaimAfterTimeout", stateMutability: "nonpayable", inputs: [{ name: "proposalId", type: "bytes32" }], outputs: [] },
] as const;

const CATEGORIES = ["Digital Assets", "Sports", "Economics", "RWA", "Regional"] as const;
const SPORTS = ["football", "basketball", "tennis", "american-football"] as const;
const proposalIdSchema = z.string().uuid("Use the proposal's reference, as My Proposals shows it.");

/** What proposing costs on this network, and whether paid proposals are switched on. */
export function proposalFee(env: NodeJS.ProcessEnv = process.env) {
  const config = getPaidSubmissionConfig(env);
  return {
    network: NETWORK.label,
    chainId: config.chainId,
    chainName: NETWORK.chainName,
    token: config.token.symbol,
    fee: String(PROPOSAL_FEE_WHOLE_TOKENS),
    paidProposalsOpen: config.enabled,
    escrow: config.escrowAddress,
  };
}

/** Pure: the proposal exactly as the site's form builds it, with the reasons it would be refused (empty when none). */
export function buildProposal(input: {
  question: string; description: string; category: string; sport?: string;
  closesAt: string; resolvesAt: string; resolutionCriteria: string;
}) {
  const proposal = {
    question: input.question.trim(),
    description: input.description.trim(),
    category: input.category,
    ...(input.sport ? { sport: input.sport } : {}),
    closesAt: input.closesAt,
    resolvesAt: input.resolvesAt,
    resolutionRule: {
      sourceId: HUMAN_VALIDATION_SOURCE,
      metric: HUMAN_VALIDATION_METRIC,
      comparison: "EQUALS" as const,
      targetValue: 1,
      observationTime: input.resolvesAt,
      description: input.resolutionCriteria.trim(),
    },
  };
  const result = manualMarketProposalSchema.safeParse(proposal);
  const problems = result.success ? [] : result.error.issues.map((issue) => {
    const field = issue.path.join(".") === "resolutionRule.description" ? "resolutionCriteria" : issue.path.join(".");
    return field ? `${field}: ${issue.message}` : issue.message;
  });
  return { proposal, problems };
}

const getProposalFee: McpTool = {
  name: "get_proposal_fee",
  title: "What proposing a market costs",
  description: "What it costs to propose a new market on this network, in which token, and how the fee is held, refunded or taken back. Give a wallet to check whether it proposes for free.",
  input: z.object({ wallet: walletSchema.optional() }),
  readOnly: true,
  async run(args) {
    const fee = proposalFee();
    const free = args.wallet ? isMarketCreatorWallet(String(args.wallet)) : undefined;
    return {
      ...fee,
      ...(free === undefined ? {} : { walletProposesFree: free }),
      howItWorks: [
        `Regular wallets pay exactly ${fee.fee} ${fee.token} on ${fee.chainName}, held by the proposal fee escrow, not by Asset Oracle.`,
        "If a reviewer approves the proposal, the fee goes to the treasury. If they reject it, the whole fee is refunded.",
        "If nobody decides within 14 days, the person can take the whole fee back (prepare_proposal_fee_reclaim).",
        "Market makers propose for free. A proposal is never published until a reviewer approves it.",
      ],
      ...(fee.paidProposalsOpen ? {} : { note: `Paid proposals are switched off on ${fee.network} right now, so only market makers can propose.` }),
    };
  },
};

const prepareMarketProposal: McpTool = {
  name: "prepare_market_proposal",
  title: "Prepare a market proposal",
  description: "Checks a new market question against Asset Oracle's rules and returns a link that opens the proposal form with it filled in. The person reviews it, signs in with their wallet and submits it; regular wallets then pay the proposal fee (see get_proposal_fee). Sends nothing and publishes nothing: a reviewer decides.",
  input: z.object({
    question: z.string().max(240).describe("The yes-or-no question, 15 to 240 characters."),
    description: z.string().max(2000).describe("Context for traders, 20 to 2000 characters."),
    category: z.enum(CATEGORIES),
    sport: z.enum(SPORTS).optional().describe("Required for Sports, and only for Sports."),
    closesAt: z.string().max(40).describe("When staking closes, ISO 8601 with a time zone, such as 2027-01-31T18:00:00Z. Must be in the future."),
    resolvesAt: z.string().max(40).describe("The deadline for the result, ISO 8601 with a time zone, after closesAt."),
    resolutionCriteria: z.string().max(2000).describe("What must happen for YES or NO to win, and where validators check it. At least 10 characters."),
    wallet: walletSchema.optional().describe("The proposer's wallet, to say whether they pay the fee. Optional."),
  }),
  readOnly: false,
  async run(args, context) {
    const { proposal, problems } = buildProposal({
      question: String(args.question), description: String(args.description), category: String(args.category),
      ...(args.sport ? { sport: String(args.sport) } : {}),
      closesAt: String(args.closesAt), resolvesAt: String(args.resolvesAt), resolutionCriteria: String(args.resolutionCriteria),
    });
    if (problems.length) throw new ToolError(`This proposal would be refused: ${problems.join("; ")}.`);
    const fee = proposalFee();
    const free = args.wallet ? isMarketCreatorWallet(String(args.wallet)) : undefined;
    if (free !== true && !fee.paidProposalsOpen) {
      throw new ToolError(`Paid proposals are switched off on ${fee.network} right now, so only market makers can propose.`);
    }
    const costs = free === true
      ? "Free: this wallet is a market maker, so no fee and no transaction are needed."
      : `${free === false ? "" : "Unless the wallet is a market maker, "}${fee.fee} ${fee.token} on ${fee.chainName}, plus gas. The fee is held in escrow: refunded if the proposal is rejected, and the person can take it back if nobody decides within 14 days.`;
    return {
      action: "market_proposal",
      proposal: {
        question: proposal.question, description: proposal.description, category: proposal.category,
        ...(proposal.sport ? { sport: proposal.sport } : {}),
        closesAt: proposal.closesAt, resolvesAt: proposal.resolvesAt, resolutionCriteria: proposal.resolutionRule.description,
      },
      costs,
      signLink: link(context.siteUrl, "/my-proposals/propose", {
        question: proposal.question,
        details: proposal.description,
        category: proposal.category,
        sport: proposal.sport,
        closes: proposal.closesAt,
        resolves: proposal.resolvesAt,
        criteria: proposal.resolutionRule.description,
      }),
      howToSign: "The link opens the proposal form with everything filled in. The person checks it, signs in with their wallet, presses Submit proposal and, unless they're a market maker, pays the fee in their wallet.",
      nextStep: "Give the person the signLink and tell them what it costs. Nothing has been sent, and a reviewer still decides whether the market is published.",
    };
  },
};

type EscrowRecord = { payer: Address; decision: number; paidAt: bigint };

/** The fee `wallet` paid for a proposal, under the live escrow's key or escrow V2's paymentKey(wallet, id) (AUD-I5). */
async function readEscrow(escrow: Address, proposalId: string, wallet: string): Promise<EscrowRecord & { timeout: bigint }> {
  const client = createEvmPublicClient(NETWORK.chainId);
  const id = keccak256(stringToHex(proposalId)) as Hex;
  let timeout: bigint;
  try {
    timeout = await client.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "REVIEW_TIMEOUT" });
  } catch {
    throw new ToolError(`The proposal fee escrow on ${NETWORK.label} doesn't let a fee be taken back. A reviewer refunds the fee when they reject a proposal.`);
  }
  try {
    const payment = await readEscrowPayment(client, escrow, wallet, id);
    const paidAt = payment.decision === 0 ? 0n : await client.readContract({ address: escrow, abi: ESCROW_ABI, functionName: "paidAt", args: [payment.key] });
    return { payer: payment.payer, decision: payment.decision, paidAt, timeout };
  } catch {
    throw new ToolError("The proposal fee couldn't be read on-chain just now. Try again shortly.");
  }
}

/** Pure: whether `wallet` can take the fee back at `nowSeconds`, and if not, why. */
export function reclaimProblem(record: EscrowRecord & { timeout: bigint }, wallet: string, nowSeconds: number): string | null {
  if (record.decision === 0) return "This wallet paid no fee for this proposal on this network.";
  if (record.payer.toLowerCase() !== wallet.toLowerCase()) return "This fee was paid by another wallet. Only the wallet that paid can take it back.";
  if (record.decision !== 1) return `This fee is already settled (${(DECISION_NAMES[record.decision] ?? "UNKNOWN").toLowerCase()}), so there's nothing to take back.`;
  const from = Number(record.paidAt + record.timeout);
  if (nowSeconds < from) return `A reviewer still has until ${new Date(from * 1000).toISOString()} to decide. The fee can be taken back after that if nobody has.`;
  return null;
}

const prepareProposalFeeReclaim: McpTool = {
  name: "prepare_proposal_fee_reclaim",
  title: "Prepare taking a proposal fee back",
  description: "When nobody reviewed a paid proposal within 14 days, the wallet that paid can take the whole fee back, which closes the proposal. Give the proposal's reference to prepare it, or leave it out to list this wallet's fees still waiting for a review. Sends nothing.",
  input: z.object({
    wallet: walletSchema,
    proposalId: proposalIdSchema.optional().describe("The proposal's reference (a UUID), as My Proposals shows it. Leave out to list the wallet's fees waiting for a review."),
  }),
  readOnly: false,
  async run(args, context) {
    const wallet = getAddress(String(args.wallet));
    const fee = proposalFee();
    if (!fee.escrow) throw new ToolError(`Paid proposals aren't set up on ${fee.network}, so there's no fee to take back.`);
    const escrow = fee.escrow as Address;
    const nowSeconds = Math.floor(context.now / 1000);

    if (!args.proposalId) {
      const rows = await database.query<{ proposal_id: string }>(
        `SELECT proposal_id FROM paid_market_submissions
          WHERE wallet_address = $1 AND status = 'PAID_PENDING_REVIEW' AND chain_id = $2
          ORDER BY updated_at ASC LIMIT 20`,
        [wallet.toLowerCase(), NETWORK.chainId],
      );
      const fees = [];
      for (const row of rows.rows) {
        const record = await readEscrow(escrow, row.proposal_id, wallet);
        if (record.decision !== 1 || record.payer.toLowerCase() !== wallet.toLowerCase()) continue;
        const from = Number(record.paidAt + record.timeout);
        fees.push({ proposalId: row.proposal_id, canTakeBackFrom: new Date(from * 1000).toISOString(), canTakeBackNow: nowSeconds >= from });
      }
      return {
        wallet, token: fee.token, feeEach: fee.fee, fees,
        note: fees.length
          ? "Call this tool again with a proposalId that can be taken back now to prepare it."
          : "This wallet has no proposal fees waiting for a review.",
      };
    }

    const proposalId = String(args.proposalId).toLowerCase();
    const record = await readEscrow(escrow, proposalId, wallet);
    const problem = reclaimProblem(record, wallet, nowSeconds);
    if (problem) throw new ToolError(problem);
    return signed(context, {
      action: "proposal_fee_reclaim", chainId: fee.chainId, proposalId, token: fee.token,
      toTakeBack: fee.fee,
      costs: "Gas only. The whole fee goes back to the wallet that paid it, and the proposal is closed.",
      signLink: link(context.siteUrl, "/my-proposals/submissions", {}),
      howToSign: "The link opens My Proposals. The person signs in, finds this proposal and presses Take back my fee.",
    }, () => [actionTransaction("reclaim_proposal_fee", "Take the proposal fee back from the escrow", fee.chainId, escrow,
      encodeFunctionData({ abi: ESCROW_ABI, functionName: "reclaimAfterTimeout", args: [keccak256(stringToHex(proposalId)) as Hex] }))], wallet);
  },
};

export const PROPOSAL_TOOLS: readonly McpTool[] = [getProposalFee, prepareMarketProposal, prepareProposalFeeReclaim];
