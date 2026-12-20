// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/**
 * @title ProposalFeeEscrowV2
 * @notice Version 2 (next mainnet version, not deployed): audit fix D10. Each payment is stored under a key made from
 *         the payer and the proposal ID, keccak256(abi.encode(payer, proposalId)), so someone who watches pending
 *         transactions and pays first for the same proposal ID only creates their own entry and can no longer block
 *         the real proposer. The function names and argument types are unchanged: `proposalPayments`,
 *         `approveAndRelease` and `rejectAndRefund` take that key (see `paymentKey`), `submitProposalFee` and
 *         `reclaimAfterTimeout` still take the proposal ID, and events still carry the proposal ID and the payer.
 *
 *         Version 1 notes: holds a fixed 10-token proposal fee until an authorised reviewer
 *         approves the proposal (release to Treasury) or rejects it (refund
 *         to the original payer).
 * @dev Same behaviour and external interface as ManualProposalFeeEscrow, but
 *      the fee is derived from the token's on-chain decimals at deployment
 *      (10 * 10**decimals) instead of being hardcoded for a 6-decimal token.
 *      Used for Asset Chain mainnet (USDT). ManualProposalFeeEscrow is kept
 *      unchanged because the live Enugu testnet escrow is verified against it.
 *      No owner withdrawal or rescue function: pending fees cannot be swept.
 *      Deploy a new instance for each network.
 *
 *      Version 2 (November 2026 audit): if no reviewer decides within REVIEW_TIMEOUT, the payer
 *      can take the full fee back with `reclaimAfterTimeout`, so a fee can never be stuck.
 */
contract ProposalFeeEscrowV2 is AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant REVIEWER_ROLE = keccak256("REVIEWER_ROLE");
    /// @notice Fee in whole tokens.
    uint256 public constant FEE_WHOLE_TOKENS = 10;
    /// @notice Upper bound on supported token decimals.
    uint8 public constant MAX_TOKEN_DECIMALS = 30;
    /// @notice After this long without a decision, the payer may reclaim the fee.
    uint64 public constant REVIEW_TIMEOUT = 14 days;

    enum Decision {
        NONE,
        PENDING,
        APPROVED,
        REJECTED,
        RECLAIMED
    }

    struct ProposalPayment {
        address payer;
        Decision decision;
    }

    IERC20 public immutable token;
    uint8 public immutable tokenDecimals;
    /// @notice Exact fee in atomic units: FEE_WHOLE_TOKENS * 10**tokenDecimals.
    uint256 public immutable PROPOSAL_FEE;
    address public treasury;
    /// @notice Payments by key: paymentKey(payer, proposalId).
    mapping(bytes32 => ProposalPayment) public proposalPayments;
    /// @notice When each fee was paid, by key. Kept outside ProposalPayment so its getter keeps its shape.
    mapping(bytes32 => uint64) public paidAt;
    /// @notice Version 2: the proposal ID behind each key, for events and tools.
    mapping(bytes32 => bytes32) public proposalIdOf;

    event ProposalFeeEscrowed(bytes32 indexed proposalId, address indexed payer, uint256 amount);
    event ProposalFeeReleased(bytes32 indexed proposalId, address indexed payer, address indexed treasury, uint256 amount, address reviewer);
    event ProposalFeeRefunded(bytes32 indexed proposalId, address indexed payer, uint256 amount, address reviewer);
    event ReviewerUpdated(address indexed reviewer, bool enabled);
    event ProposalFeeReclaimed(bytes32 indexed proposalId, address indexed payer, uint256 amount);

    error InvalidAddress();
    error InvalidToken();
    error InvalidProposalId();
    error ProposalAlreadyExists();
    error ProposalNotPending();
    error ExactTransferRequired();
    error NotPayer();
    error ReviewWindowActive();

    constructor(address initialAdmin, address token_, address treasury_) {
        if (initialAdmin == address(0) || treasury_ == address(0)) revert InvalidAddress();
        if (token_ == address(0) || token_.code.length == 0) revert InvalidToken();
        uint8 decimals_;
        try IERC20Metadata(token_).decimals() returns (uint8 reported) {
            decimals_ = reported;
        } catch {
            revert InvalidToken();
        }
        if (decimals_ > MAX_TOKEN_DECIMALS) revert InvalidToken();

        token = IERC20(token_);
        tokenDecimals = decimals_;
        PROPOSAL_FEE = FEE_WHOLE_TOKENS * (10 ** uint256(decimals_));
        treasury = treasury_;
        _grantRole(DEFAULT_ADMIN_ROLE, initialAdmin);
        _grantRole(REVIEWER_ROLE, initialAdmin);
    }

    /// @notice Fee token address. Same getter name as ManualProposalFeeEscrow so the
    ///         backend can verify either escrow with one ABI.
    function usdc() external view returns (address) {
        return address(token);
    }

    /// @notice Allow the administrator to add or remove proposal reviewers.
    function setReviewer(address reviewer, bool enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (reviewer == address(0)) revert InvalidAddress();
        if (enabled) _grantRole(REVIEWER_ROLE, reviewer);
        else _revokeRole(REVIEWER_ROLE, reviewer);
        emit ReviewerUpdated(reviewer, enabled);
    }

    /// @notice Version 2: the key a payment is stored under.
    function paymentKey(address payer, bytes32 proposalId) public pure returns (bytes32) {
        return keccak256(abi.encode(payer, proposalId));
    }

    /// @notice Escrow exactly PROPOSAL_FEE for one proposal identifier, under the caller's own key.
    /// @dev The caller must approve this contract to spend PROPOSAL_FEE first.
    function submitProposalFee(bytes32 proposalId) external nonReentrant {
        if (proposalId == bytes32(0)) revert InvalidProposalId();
        bytes32 key = paymentKey(msg.sender, proposalId);
        if (proposalPayments[key].decision != Decision.NONE) revert ProposalAlreadyExists();

        uint256 beforeBalance = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), PROPOSAL_FEE);
        uint256 received = token.balanceOf(address(this)) - beforeBalance;
        if (received != PROPOSAL_FEE) revert ExactTransferRequired();

        proposalPayments[key] = ProposalPayment({
            payer: msg.sender,
            decision: Decision.PENDING
        });
        paidAt[key] = uint64(block.timestamp);
        proposalIdOf[key] = proposalId;
        emit ProposalFeeEscrowed(proposalId, msg.sender, PROPOSAL_FEE);
    }

    /// @notice Approve a proposal and release its fee to the configured Treasury.
    /// @dev State is updated before the external token transfer; a failed transfer
    ///      reverts the entire transaction and leaves the proposal pending.
    function approveAndRelease(bytes32 key) external onlyRole(REVIEWER_ROLE) nonReentrant {
        ProposalPayment storage payment = proposalPayments[key];
        if (payment.decision != Decision.PENDING) revert ProposalNotPending();

        payment.decision = Decision.APPROVED;
        uint256 beforeBalance = token.balanceOf(treasury);
        token.safeTransfer(treasury, PROPOSAL_FEE);
        if (token.balanceOf(treasury) - beforeBalance != PROPOSAL_FEE) revert ExactTransferRequired();

        emit ProposalFeeReleased(proposalIdOf[key], payment.payer, treasury, PROPOSAL_FEE, msg.sender);
    }

    /// @notice Reject a proposal and refund the complete fee to its original payer.
    function rejectAndRefund(bytes32 key) external onlyRole(REVIEWER_ROLE) nonReentrant {
        ProposalPayment storage payment = proposalPayments[key];
        if (payment.decision != Decision.PENDING) revert ProposalNotPending();

        address payer = payment.payer;
        payment.decision = Decision.REJECTED;
        uint256 beforeBalance = token.balanceOf(payer);
        token.safeTransfer(payer, PROPOSAL_FEE);
        if (token.balanceOf(payer) - beforeBalance != PROPOSAL_FEE) revert ExactTransferRequired();

        emit ProposalFeeRefunded(proposalIdOf[key], payer, PROPOSAL_FEE, msg.sender);
    }

    /// @notice The payer takes the full fee back when no reviewer decided within REVIEW_TIMEOUT.
    function reclaimAfterTimeout(bytes32 proposalId) external nonReentrant {
        bytes32 key = paymentKey(msg.sender, proposalId);
        ProposalPayment storage payment = proposalPayments[key];
        if (payment.decision != Decision.PENDING) revert ProposalNotPending();
        if (msg.sender != payment.payer) revert NotPayer();
        if (block.timestamp < uint256(paidAt[key]) + REVIEW_TIMEOUT) revert ReviewWindowActive();

        payment.decision = Decision.RECLAIMED;
        uint256 beforeBalance = token.balanceOf(msg.sender);
        token.safeTransfer(msg.sender, PROPOSAL_FEE);
        if (token.balanceOf(msg.sender) - beforeBalance != PROPOSAL_FEE) revert ExactTransferRequired();

        emit ProposalFeeReclaimed(proposalId, msg.sender, PROPOSAL_FEE);
    }
}
