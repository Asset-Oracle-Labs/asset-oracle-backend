// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AssetOracleVerify} from "./AssetOracleVerify.sol";

/**
 * @title AssetOracleMatchCards
 * @notice One shared pot per match card (owner's design, 26 Dec 2026). A card is one sporting event with up to 128
 *         yes/no questions. A slip backs one answer on each of 1 to 10 questions with ONE stake. A slip wins only if
 *         every one of its answers is right; one wrong answer loses the whole slip.
 *
 *         Settlement: every winning slip gets its stake back, then the losing slips' stakes, less a 10% settlement
 *         fee, are shared between winning slips by stake x weight. The weight doubles with each correct pick:
 *         1, 2, 4, 8, 16, 32, and 64 for 7 to 10 picks. If no slip wins, every stake is refunded and no settlement fee
 *         is taken. A 1% trading fee is paid on top of each stake; it is kept once the card settles and refunded with
 *         the stake if the card is refunded or cancelled.
 *
 *         Results come from Asset Oracle Verify (the same five validators that settle markets). This contract is a
 *         Verify requester: it asks one question per card question that at least one slip picked. A question that ends
 *         INVALID is dropped from every slip that picked it; a slip whose picks were all dropped gets its stake back.
 *
 *         No function can send players' money anywhere but back to them or to winners.
 * @dev Every long-running step (asking questions, reading results, tallying, paying) runs in batches that anyone
 *      may push, so a card of any size can be settled.
 */
contract AssetOracleMatchCards is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 public constant MAX_QUESTIONS = 128;
    uint256 public constant MAX_PICKS = 10;
    uint256 public constant MIN_WALLETS = 2;
    /// @notice Paid on top of the stake, in basis points: 1% on testnet, 2% on mainnet (owner, 27 Dec 2026). Set once.
    uint256 public immutable TRADING_FEE_BPS;
    /// @notice Taken from the losing stakes, in basis points: 10% on testnet, 5% on mainnet (owner, 27 Dec 2026). Set once.
    uint256 public immutable SETTLEMENT_FEE_BPS;
    uint256 public constant MAX_TRADING_FEE_BPS = 500; // 5%
    uint256 public constant MAX_SETTLEMENT_FEE_BPS = 2_000; // 20%
    uint256 public constant VALIDATOR_SHARE_BPS = 1_500; // 15% of the settlement fee; the treasury gets 85%
    uint256 public constant MAX_WEIGHT = 64;
    uint64 public constant RESOLUTION_SAFETY_TIMEOUT = 30 days;
    uint256 public constant MAX_BATCH = 500;
    /// @notice Upper bound for the minimum stake and the dispute bond, in whole tokens.
    uint256 internal constant MAX_STAKE_OR_BOND_WHOLE_TOKENS = 1_000;

    enum Status { NONE, OPEN, RESOLVING, TALLYING, SETTLED, REFUNDABLE, CANCELLED }
    /// @dev Same numbering as Asset Oracle Verify.
    enum Outcome { UNRESOLVED, YES, NO, INVALID }
    enum SlipResult { PENDING, WON, LOST, REFUNDED }

    struct Card {
        address creator;
        address token;
        uint64 lockTime;
        uint64 challengePeriod;
        Status status;
        uint8 questionCount;
        uint8 askCursor; // next question index to look at when asking Verify
        uint8 askedCount;
        uint8 finalCount;
        bool noWinners;
        uint128 pickedMask; // questions at least one slip picked
        uint128 yesMask; // final YES results
        uint128 invalidMask; // final INVALID results
        uint256 minStake;
        uint256 disputeBond;
        uint256 totalStaked;
        uint256 heldTradingFee;
        uint256 wallets;
    }

    struct Tally {
        uint256 tallied;
        uint256 paidCount;
        uint256 winningStake;
        uint256 winningWeight;
        uint256 refundStake;
        uint256 losingPot;
        uint256 settlementFee;
        uint256 distributable;
        uint256 paidOut;
        uint256 validatorFee;
        uint256 validatorPoints;
    }

    struct Question {
        bytes32 textHash; // keccak256(abi.encode(question, resolutionRules, evidenceSource)); the text is in QuestionAdded
        uint8 group; // 0 = no group; two YES picks in one group can never both be right, so they are refused
        Outcome outcome;
        uint256 verifyQuestionId;
    }

    struct Slip {
        address owner;
        uint128 pickedMask;
        uint128 yesPickMask;
        SlipResult result;
        bool paid;
        uint256 cardId;
        uint256 stake;
        uint256 tradingFee;
    }

    struct Dispute {
        address disputant;
        uint256 bond;
        Outcome challenged;
        bool settled;
    }

    AssetOracleVerify public immutable verify;
    address public treasury;
    address public validatorRewardPool;
    bool public paused;

    mapping(address => bool) public isCardCreator;
    mapping(address => bool) public tokenEnabled;
    mapping(address => uint256) public minimumStake;
    mapping(address => uint256) public disputeBondOf;
    mapping(address => uint8) public tokenDecimals;

    uint256 public cardCount;
    uint256 public slipCount;
    mapping(uint256 => Card) internal cards;
    mapping(uint256 => Tally) internal tallies;
    mapping(uint256 => mapping(uint256 => Question)) internal questions;
    mapping(uint256 => uint256[]) internal cardSlips;
    mapping(uint256 => Slip) public slips;
    /// @notice Questions each wallet picked on each card, across all its slips (any bit = the wallet is on the card).
    mapping(uint256 => mapping(address => uint128)) public walletPickedMask;
    mapping(uint256 => mapping(uint256 => Dispute)) public disputes;
    mapping(uint256 => mapping(address => uint256)) public validatorPoints;
    mapping(uint256 => mapping(address => bool)) public validatorFeeClaimed;
    mapping(address => mapping(address => uint256)) public withdrawable;

    event CardCreatorUpdated(address indexed account, bool enabled);
    event TokenConfigured(address indexed token, bool enabled, uint8 decimals, uint256 minimumStake, uint256 disputeBond);
    event FeeRecipientsUpdated(address treasury, address validatorRewardPool);
    event PausedSet(bool paused);
    event CardCreated(uint256 indexed cardId, address indexed creator, address indexed token, uint64 lockTime);
    event QuestionAdded(uint256 indexed cardId, uint8 indexed questionIndex, uint8 group, string question, string resolutionRules, string evidenceSource);
    event SlipPlaced(uint256 indexed slipId, uint256 indexed cardId, address indexed owner, uint128 pickedMask, uint128 yesPickMask, uint256 stake, uint256 tradingFee);
    event CardClosed(uint256 indexed cardId, uint256 wallets, uint256 totalStaked);
    event QuestionAsked(uint256 indexed cardId, uint8 indexed questionIndex, uint256 verifyQuestionId);
    event QuestionResolved(uint256 indexed cardId, uint8 indexed questionIndex, Outcome outcome);
    event QuestionDisputed(uint256 indexed cardId, uint8 indexed questionIndex, address indexed disputant, bytes32 evidenceHash, uint256 bond);
    event DisputeBondReturned(uint256 indexed cardId, uint8 indexed questionIndex, address indexed disputant, uint256 bond);
    event DisputeBondForfeited(uint256 indexed cardId, uint8 indexed questionIndex, address indexed disputant, uint256 bond);
    event CardTallying(uint256 indexed cardId);
    event CardSettled(uint256 indexed cardId, uint256 winningStake, uint256 winningWeight, uint256 losingPot, uint256 settlementFee, bool noWinners);
    event CardRefundable(uint256 indexed cardId);
    event CardCancelled(uint256 indexed cardId, bytes32 reasonHash);
    event SlipPaid(uint256 indexed slipId, address indexed owner, SlipResult result, uint256 amount);
    event Credited(address indexed account, address indexed token, uint256 amount);
    event Withdrawn(address indexed account, address indexed token, uint256 amount);

    error InvalidAddress();
    error InvalidParameters();
    error InvalidToken();
    error NotCardCreator();
    error Paused();
    error CardNotFound();
    error InvalidStatus();
    error CardLocked();
    error NotLockedYet();
    error ValidatorCannotStake();
    error InvalidPicks();
    error StakeBelowMinimum();
    error ExactTransferRequired();
    error NotOnQuestion();
    error ChallengeWindowClosed();
    error AlreadyDisputed();
    error NotTimedOut();
    error SlipNotFound();
    error AlreadyPaid();
    error NothingToClaim();
    error OwnershipCannotBeRenounced();

    modifier onlyCardCreator() {
        if (!isCardCreator[msg.sender] && msg.sender != owner()) revert NotCardCreator();
        _;
    }

    constructor(
        address initialOwner,
        address verify_,
        address treasury_,
        address validatorRewardPool_,
        uint256 tradingFeeBps_,
        uint256 settlementFeeBps_
    ) Ownable(initialOwner) {
        if (initialOwner == address(0) || verify_.code.length == 0 || treasury_ == address(0) || validatorRewardPool_ == address(0)) {
            revert InvalidAddress();
        }
        if (tradingFeeBps_ == 0 || tradingFeeBps_ > MAX_TRADING_FEE_BPS || settlementFeeBps_ == 0 || settlementFeeBps_ > MAX_SETTLEMENT_FEE_BPS) {
            revert InvalidParameters();
        }
        TRADING_FEE_BPS = tradingFeeBps_;
        SETTLEMENT_FEE_BPS = settlementFeeBps_;
        verify = AssetOracleVerify(verify_);
        treasury = treasury_;
        validatorRewardPool = validatorRewardPool_;
    }

    // ------------------------------------------------------------------ owner

    function renounceOwnership() public view override onlyOwner {
        revert OwnershipCannotBeRenounced();
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setCardCreator(address account, bool enabled) external onlyOwner {
        if (account == address(0)) revert InvalidAddress();
        isCardCreator[account] = enabled;
        emit CardCreatorUpdated(account, enabled);
    }

    function setFeeRecipients(address treasury_, address validatorRewardPool_) external onlyOwner {
        if (treasury_ == address(0) || validatorRewardPool_ == address(0)) revert InvalidAddress();
        treasury = treasury_;
        validatorRewardPool = validatorRewardPool_;
        emit FeeRecipientsUpdated(treasury_, validatorRewardPool_);
    }

    /// @notice Allow a stake token. New cards copy its minimum stake and dispute bond; cards already open keep theirs.
    function configureToken(address token, bool enabled, uint8 expectedDecimals, uint256 minStake, uint256 bond) external onlyOwner {
        if (token.code.length == 0) revert InvalidToken();
        if (enabled) {
            (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSignature("decimals()"));
            if (!ok || data.length < 32 || abi.decode(data, (uint8)) != expectedDecimals) revert InvalidToken();
            uint256 cap = MAX_STAKE_OR_BOND_WHOLE_TOKENS * (10 ** uint256(expectedDecimals));
            if (minStake == 0 || minStake > cap || bond > cap) revert InvalidParameters();
        }
        tokenEnabled[token] = enabled;
        tokenDecimals[token] = expectedDecimals;
        minimumStake[token] = minStake;
        disputeBondOf[token] = bond;
        emit TokenConfigured(token, enabled, expectedDecimals, minStake, bond);
    }

    // ------------------------------------------------------------------ cards

    /// @notice Open a card: one event and one lock time for all of its questions. Add questions with addQuestions.
    function createCard(address token, uint64 lockTime, uint64 challengePeriod) external onlyCardCreator returns (uint256 cardId) {
        if (paused) revert Paused();
        if (!tokenEnabled[token]) revert InvalidToken();
        if (lockTime <= block.timestamp || challengePeriod < verify.MIN_CHALLENGE_PERIOD() || challengePeriod > verify.MAX_CHALLENGE_PERIOD()) {
            revert InvalidParameters();
        }
        cardId = ++cardCount;
        Card storage card = cards[cardId];
        card.creator = msg.sender;
        card.token = token;
        card.lockTime = lockTime;
        card.challengePeriod = challengePeriod;
        card.status = Status.OPEN;
        card.minStake = minimumStake[token];
        card.disputeBond = disputeBondOf[token];
        emit CardCreated(cardId, msg.sender, token, lockTime);
    }

    /// @notice Add yes/no questions to a card, in batches, up to 128 in all, until its first slip. The full text goes in
    ///         an event for validators and apps; storage keeps its hash.
    function addQuestions(
        uint256 cardId,
        string[] calldata questionTexts,
        string[] calldata rules,
        string[] calldata sources,
        uint8[] calldata groups
    ) external {
        Card storage card = cards[cardId];
        if (card.status != Status.OPEN || block.timestamp >= card.lockTime) revert CardLocked();
        if (msg.sender != card.creator && msg.sender != owner()) revert NotCardCreator();
        if (cardSlips[cardId].length != 0) revert InvalidStatus();
        uint256 count = questionTexts.length;
        uint256 first = card.questionCount;
        if (count == 0 || first + count > MAX_QUESTIONS || rules.length != count || sources.length != count || groups.length != count) {
            revert InvalidParameters();
        }
        for (uint256 i = 0; i < count; i++) {
            if (bytes(questionTexts[i]).length < 12 || bytes(rules[i]).length < 20 || bytes(sources[i]).length == 0) revert InvalidParameters();
            uint256 index = first + i;
            Question storage q = questions[cardId][index];
            q.textHash = keccak256(abi.encode(questionTexts[i], rules[i], sources[i]));
            q.group = groups[i];
            emit QuestionAdded(cardId, uint8(index), groups[i], questionTexts[i], rules[i], sources[i]);
        }
        card.questionCount = uint8(first + count);
    }

    /// @notice Place one slip: one answer on each picked question (bit i of pickedMask = question i; the same bit of
    ///         yesPickMask = the YES answer), one stake. Approve stake plus the 1% trading fee first.
    function placeSlip(uint256 cardId, uint128 pickedMask, uint128 yesPickMask, uint256 stake) external nonReentrant returns (uint256 slipId) {
        return _placeSlip(cardId, pickedMask, yesPickMask, stake);
    }

    /// @notice Several slips on one card in one transaction. All or nothing.
    function placeSlips(uint256 cardId, uint128[] calldata pickedMasks, uint128[] calldata yesPickMasks, uint256[] calldata stakes)
        external
        nonReentrant
        returns (uint256 firstSlipId)
    {
        uint256 count = pickedMasks.length;
        if (count == 0 || count > MAX_PICKS || yesPickMasks.length != count || stakes.length != count) revert InvalidParameters();
        for (uint256 i = 0; i < count; i++) {
            uint256 id = _placeSlip(cardId, pickedMasks[i], yesPickMasks[i], stakes[i]);
            if (i == 0) firstSlipId = id;
        }
    }

    function _placeSlip(uint256 cardId, uint128 pickedMask, uint128 yesPickMask, uint256 stake) internal returns (uint256 slipId) {
        Card storage card = cards[cardId];
        if (card.status == Status.NONE) revert CardNotFound();
        if (paused) revert Paused();
        if (card.status != Status.OPEN || block.timestamp >= card.lockTime) revert CardLocked();
        if (verify.isValidator(msg.sender)) revert ValidatorCannotStake();
        if (card.questionCount == 0) revert InvalidPicks();
        _checkPicks(cardId, card.questionCount, pickedMask, yesPickMask);
        if (stake < card.minStake) revert StakeBelowMinimum();

        // Rounded up, so splitting a stake into tiny slips cannot avoid the fee.
        uint256 tradingFee = (stake * TRADING_FEE_BPS + BPS - 1) / BPS;
        IERC20 token = IERC20(card.token);
        uint256 beforeBalance = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), stake + tradingFee);
        if (token.balanceOf(address(this)) - beforeBalance != stake + tradingFee) revert ExactTransferRequired();

        slipId = ++slipCount;
        slips[slipId] = Slip(msg.sender, pickedMask, yesPickMask, SlipResult.PENDING, false, cardId, stake, tradingFee);
        cardSlips[cardId].push(slipId);
        if (walletPickedMask[cardId][msg.sender] == 0) card.wallets++;
        walletPickedMask[cardId][msg.sender] |= pickedMask;
        card.pickedMask |= pickedMask;
        card.totalStaked += stake;
        card.heldTradingFee += tradingFee;
        emit SlipPlaced(slipId, cardId, msg.sender, pickedMask, yesPickMask, stake, tradingFee);
    }

    function _checkPicks(uint256 cardId, uint8 questionCount, uint128 pickedMask, uint128 yesPickMask) internal view {
        if (pickedMask == 0 || (yesPickMask & ~pickedMask) != 0) revert InvalidPicks();
        if (questionCount < 128 && (pickedMask >> questionCount) != 0) revert InvalidPicks();
        uint256 picks;
        uint256 groupsWithYes; // bit g = group g already has a YES pick
        uint128 rest = pickedMask;
        while (rest != 0) {
            uint256 index = _lowestBit(rest);
            rest &= rest - 1;
            picks++;
            if ((yesPickMask >> index) & 1 == 1) {
                uint8 group = questions[cardId][index].group;
                if (group != 0) {
                    if ((groupsWithYes >> group) & 1 == 1) revert InvalidPicks();
                    groupsWithYes |= uint256(1) << group;
                }
            }
        }
        if (picks > MAX_PICKS) revert InvalidPicks();
    }

    // ------------------------------------------------------------------ results

    /// @notice After lock time, anyone closes the card and asks Verify for each picked question, up to maxAsk per call.
    ///         Call again until every picked question has been asked. A card with fewer than 2 wallets is refunded.
    function closeCard(uint256 cardId, uint256 maxAsk) external nonReentrant {
        Card storage card = cards[cardId];
        if (card.status == Status.NONE) revert CardNotFound();
        if (card.status == Status.OPEN) {
            if (block.timestamp < card.lockTime) revert NotLockedYet();
            emit CardClosed(cardId, card.wallets, card.totalStaked);
            if (card.wallets < MIN_WALLETS) {
                card.status = Status.REFUNDABLE;
                emit CardRefundable(cardId);
                return;
            }
            card.status = Status.RESOLVING;
        } else if (card.status != Status.RESOLVING) {
            revert InvalidStatus();
        }
        if (maxAsk == 0 || maxAsk > MAX_QUESTIONS) revert InvalidParameters();
        uint256 asked;
        uint256 index = card.askCursor;
        while (index < card.questionCount && asked < maxAsk) {
            if ((card.pickedMask >> index) & 1 == 1) {
                uint256 ref = questionRef(cardId, index);
                uint256 questionId = verify.requestResolution(ref, card.challengePeriod);
                questions[cardId][index].verifyQuestionId = questionId;
                card.askedCount++;
                asked++;
                emit QuestionAsked(cardId, uint8(index), questionId);
            }
            index++;
        }
        // Skip unpicked questions at the end so the cursor reaches questionCount once all are asked.
        while (index < card.questionCount && (card.pickedMask >> index) & 1 == 0) index++;
        card.askCursor = uint8(index);
    }

    /// @notice Read final results from Verify (finalising them there when their window has passed), up to maxCount
    ///         questions per call. Once every picked question is final, the card moves to tallying, or is refunded if
    ///         every picked question ended INVALID.
    function resolveQuestions(uint256 cardId, uint256 maxCount) external nonReentrant {
        Card storage card = cards[cardId];
        if (card.status != Status.RESOLVING) revert InvalidStatus();
        if (card.askCursor < card.questionCount) revert InvalidStatus(); // still asking
        if (maxCount == 0 || maxCount > MAX_QUESTIONS) revert InvalidParameters();
        uint256 done;
        uint128 rest = card.pickedMask;
        while (rest != 0 && done < maxCount) {
            uint256 index = _lowestBit(rest);
            rest &= rest - 1;
            Question storage q = questions[cardId][index];
            if (q.outcome != Outcome.UNRESOLVED) continue;
            if (_tryResolve(cardId, card, index, q)) done++;
        }
        if (card.finalCount == card.askedCount) {
            if ((card.pickedMask & ~card.invalidMask) == 0) {
                card.status = Status.REFUNDABLE;
                emit CardRefundable(cardId);
            } else {
                card.status = Status.TALLYING;
                emit CardTallying(cardId);
            }
        }
    }

    function _tryResolve(uint256 cardId, Card storage card, uint256 index, Question storage q) internal returns (bool) {
        uint256 questionId = q.verifyQuestionId;
        AssetOracleVerify.Question memory vq = verify.getQuestion(questionId);
        if (vq.status == AssetOracleVerify.Status.PROPOSED && block.timestamp >= uint256(vq.proposedAt) + vq.challengePeriod) {
            verify.finalize(questionId);
            vq = verify.getQuestion(questionId);
        } else if (vq.status == AssetOracleVerify.Status.DISPUTED && block.timestamp >= uint256(vq.disputeFiledAt) + verify.DISPUTE_TIMEOUT()) {
            verify.timeoutDispute(questionId);
            vq = verify.getQuestion(questionId);
        }
        if (vq.status != AssetOracleVerify.Status.FINAL) return false;

        Outcome outcome = Outcome(uint8(vq.outcome));
        q.outcome = outcome;
        card.finalCount++;
        if (outcome == Outcome.YES) card.yesMask |= uint128(1 << index);
        else if (outcome == Outcome.INVALID) card.invalidMask |= uint128(1 << index);
        if (outcome != Outcome.INVALID) {
            address[] memory deciders = verify.getDecidingValidators(questionId);
            for (uint256 i = 0; i < deciders.length; i++) validatorPoints[cardId][deciders[i]]++;
            tallies[cardId].validatorPoints += deciders.length;
        }
        Dispute storage d = disputes[cardId][index];
        if (d.disputant != address(0) && !d.settled) {
            bool returnBond = vq.decidedBy == AssetOracleVerify.DecidedBy.DISPUTE_TIMEOUT || outcome != d.challenged;
            _settleDispute(cardId, card, index, d, returnBond);
        }
        emit QuestionResolved(cardId, uint8(index), outcome);
        return true;
    }

    /// @notice A wallet whose slip picked a question may dispute its proposed result once, inside the challenge window,
    ///         with the card's dispute bond. The bond comes back if the result changes or the dispute times out.
    function dispute(uint256 cardId, uint8 questionIndex, bytes32 evidenceHash) external nonReentrant {
        Card storage card = cards[cardId];
        if (card.status != Status.RESOLVING) revert InvalidStatus();
        if (evidenceHash == bytes32(0)) revert InvalidParameters();
        if ((walletPickedMask[cardId][msg.sender] >> questionIndex) & 1 == 0 || questionIndex >= card.questionCount) revert NotOnQuestion();
        Question storage q = questions[cardId][questionIndex];
        if (q.verifyQuestionId == 0) revert InvalidStatus();
        Dispute storage d = disputes[cardId][questionIndex];
        if (d.disputant != address(0)) revert AlreadyDisputed();
        AssetOracleVerify.Question memory vq = verify.getQuestion(q.verifyQuestionId);
        if (vq.status != AssetOracleVerify.Status.PROPOSED) revert InvalidStatus();
        if (block.timestamp >= uint256(vq.proposedAt) + vq.challengePeriod) revert ChallengeWindowClosed();
        uint256 bond = card.disputeBond;
        d.disputant = msg.sender;
        d.challenged = Outcome(uint8(vq.outcome));
        d.bond = bond;
        if (bond > 0) {
            IERC20 token = IERC20(card.token);
            uint256 beforeBalance = token.balanceOf(address(this));
            token.safeTransferFrom(msg.sender, address(this), bond);
            if (token.balanceOf(address(this)) - beforeBalance != bond) revert ExactTransferRequired();
        }
        verify.dispute(q.verifyQuestionId, evidenceHash);
        emit QuestionDisputed(cardId, questionIndex, msg.sender, evidenceHash, bond);
    }

    function _settleDispute(uint256 cardId, Card storage card, uint256 index, Dispute storage d, bool returnBond) internal {
        d.settled = true;
        if (d.bond == 0) return;
        if (returnBond) {
            _credit(d.disputant, card.token, d.bond);
            emit DisputeBondReturned(cardId, uint8(index), d.disputant, d.bond);
        } else {
            _credit(treasury, card.token, d.bond);
            emit DisputeBondForfeited(cardId, uint8(index), d.disputant, d.bond);
        }
    }

    // ------------------------------------------------------------------ tally and payouts

    /// @notice The weight of a winning slip with `picks` correct picks: 1, 2, 4, 8, 16, 32, then 64 for 7 to 10.
    function weightOf(uint256 picks) public pure returns (uint256) {
        if (picks == 0) return 0;
        if (picks >= 7) return MAX_WEIGHT;
        return uint256(1) << (picks - 1);
    }

    /// @notice Judge up to maxCount slips. Once every slip is judged, the card settles: fees are worked out and paid
    ///         to their recipients' balances, and payouts can be sent.
    function tally(uint256 cardId, uint256 maxCount) external nonReentrant {
        Card storage card = cards[cardId];
        if (card.status != Status.TALLYING) revert InvalidStatus();
        if (maxCount == 0 || maxCount > MAX_BATCH) revert InvalidParameters();
        Tally storage t = tallies[cardId];
        uint256[] storage list = cardSlips[cardId];
        uint256 end = t.tallied + maxCount;
        if (end > list.length) end = list.length;
        uint128 invalid = card.invalidMask;
        uint128 yes = card.yesMask;
        for (uint256 i = t.tallied; i < end; i++) {
            Slip storage slip = slips[list[i]];
            uint128 counted = slip.pickedMask & ~invalid;
            if (counted == 0) {
                slip.result = SlipResult.REFUNDED;
                t.refundStake += slip.stake;
            } else if ((slip.yesPickMask & counted) == (yes & counted)) {
                slip.result = SlipResult.WON;
                t.winningStake += slip.stake;
                t.winningWeight += slip.stake * weightOf(_popcount(counted));
            } else {
                slip.result = SlipResult.LOST;
            }
        }
        t.tallied = end;
        if (end == list.length) _settle(cardId, card, t);
    }

    function _settle(uint256 cardId, Card storage card, Tally storage t) internal {
        card.status = Status.SETTLED;
        // The trading fee is kept once the card settles.
        _credit(treasury, card.token, card.heldTradingFee);
        if (t.winningStake == 0) {
            card.noWinners = true; // every stake is refunded, no settlement fee
        } else {
            t.losingPot = card.totalStaked - t.winningStake - t.refundStake;
            t.settlementFee = (t.losingPot * SETTLEMENT_FEE_BPS) / BPS;
            t.distributable = t.losingPot - t.settlementFee;
            uint256 validatorFee = (t.settlementFee * VALIDATOR_SHARE_BPS) / BPS;
            if (t.validatorPoints == 0) {
                _credit(validatorRewardPool, card.token, validatorFee);
            } else {
                t.validatorFee = validatorFee;
            }
            _credit(treasury, card.token, t.settlementFee - validatorFee);
        }
        emit CardSettled(cardId, t.winningStake, t.winningWeight, t.losingPot, t.settlementFee, card.noWinners);
    }

    /// @notice What a slip is owed now: on a settled card, its payout; on a refunded or cancelled card, stake plus fee.
    function payoutOf(uint256 slipId) public view returns (uint256) {
        Slip storage slip = slips[slipId];
        if (slip.owner == address(0)) revert SlipNotFound();
        Card storage card = cards[slip.cardId];
        if (card.status == Status.REFUNDABLE || card.status == Status.CANCELLED) return slip.stake + slip.tradingFee;
        if (card.status != Status.SETTLED) return 0;
        if (card.noWinners || slip.result == SlipResult.REFUNDED) return slip.stake;
        if (slip.result != SlipResult.WON) return 0;
        Tally storage t = tallies[slip.cardId];
        uint256 counted = _popcount(slip.pickedMask & ~card.invalidMask);
        return slip.stake + (t.distributable * slip.stake * weightOf(counted)) / t.winningWeight;
    }

    /// @notice Pay listed slips (to their owners). Anyone may call it; money only ever goes to the slip's owner.
    function paySlips(uint256[] calldata slipIds) external nonReentrant {
        if (slipIds.length == 0 || slipIds.length > MAX_BATCH) revert InvalidParameters();
        for (uint256 i = 0; i < slipIds.length; i++) _pay(slipIds[i]);
    }

    /// @notice Pay the next maxCount slips of a card, in order, skipping ones already paid.
    function distribute(uint256 cardId, uint256 startIndex, uint256 maxCount) external nonReentrant {
        if (maxCount == 0 || maxCount > MAX_BATCH) revert InvalidParameters();
        uint256[] storage list = cardSlips[cardId];
        uint256 end = startIndex + maxCount;
        if (end > list.length) end = list.length;
        for (uint256 i = startIndex; i < end; i++) {
            if (!slips[list[i]].paid) _pay(list[i]);
        }
    }

    function _pay(uint256 slipId) internal {
        Slip storage slip = slips[slipId];
        if (slip.owner == address(0)) revert SlipNotFound();
        if (slip.paid) revert AlreadyPaid();
        Card storage card = cards[slip.cardId];
        Status status = card.status;
        if (status != Status.SETTLED && status != Status.REFUNDABLE && status != Status.CANCELLED) revert InvalidStatus();
        uint256 amount = payoutOf(slipId);
        slip.paid = true;
        Tally storage t = tallies[slip.cardId];
        t.paidCount++;
        t.paidOut += amount;
        if (amount > 0) IERC20(card.token).safeTransfer(slip.owner, amount);
        emit SlipPaid(slipId, slip.owner, slip.result, amount);
        // Once every slip of a settled card is paid, rounding dust goes to the treasury.
        if (status == Status.SETTLED && t.paidCount == cardSlips[slip.cardId].length) {
            uint256 owedTotal = card.totalStaked - t.settlementFee;
            if (owedTotal > t.paidOut) _credit(treasury, card.token, owedTotal - t.paidOut);
        }
    }

    /// @notice A deciding validator's share of a card's validator fee, by the number of the card's questions it decided.
    function claimValidatorFee(uint256 cardId) external nonReentrant {
        Card storage card = cards[cardId];
        Tally storage t = tallies[cardId];
        uint256 points = validatorPoints[cardId][msg.sender];
        if (card.status != Status.SETTLED || t.validatorFee == 0 || points == 0 || validatorFeeClaimed[cardId][msg.sender]) revert NothingToClaim();
        validatorFeeClaimed[cardId][msg.sender] = true;
        _credit(msg.sender, card.token, (t.validatorFee * points) / t.validatorPoints);
    }

    // ------------------------------------------------------------------ exits

    /// @notice The owner may cancel a card before it settles: every slip gets its stake and trading fee back.
    function cancelCard(uint256 cardId, bytes32 reasonHash) external onlyOwner {
        Card storage card = cards[cardId];
        if (card.status != Status.OPEN && card.status != Status.RESOLVING && card.status != Status.TALLYING) revert InvalidStatus();
        card.status = Status.CANCELLED;
        _returnOpenDisputeBonds(cardId, card);
        emit CardCancelled(cardId, reasonHash);
    }

    /// @notice If results are still not final 30 days after lock time, anyone may make the card refundable.
    function refundTimedOut(uint256 cardId) external nonReentrant {
        Card storage card = cards[cardId];
        if (card.status != Status.RESOLVING) revert InvalidStatus();
        if (block.timestamp < uint256(card.lockTime) + RESOLUTION_SAFETY_TIMEOUT) revert NotTimedOut();
        card.status = Status.REFUNDABLE;
        _returnOpenDisputeBonds(cardId, card);
        emit CardRefundable(cardId);
    }

    function _returnOpenDisputeBonds(uint256 cardId, Card storage card) internal {
        uint256 count = card.questionCount;
        for (uint256 i = 0; i < count; i++) {
            Dispute storage d = disputes[cardId][i];
            if (d.disputant != address(0) && !d.settled) _settleDispute(cardId, card, i, d, true);
        }
    }

    // ------------------------------------------------------------------ balances

    function withdraw(address token) external nonReentrant {
        _withdraw(msg.sender, token);
    }

    /// @notice Anyone (for example the bot) may send an account its balance; it only ever goes to that account.
    function withdrawFor(address account, address token) external nonReentrant {
        _withdraw(account, token);
    }

    function _withdraw(address account, address token) internal {
        uint256 amount = withdrawable[account][token];
        if (amount == 0) revert NothingToClaim();
        withdrawable[account][token] = 0;
        IERC20(token).safeTransfer(account, amount);
        emit Withdrawn(account, token, amount);
    }

    function _credit(address account, address token, uint256 amount) internal {
        if (amount == 0) return;
        withdrawable[account][token] += amount;
        emit Credited(account, token, amount);
    }

    // ------------------------------------------------------------------ Verify and reads

    /// @notice The reference this contract uses with Verify for question `index` of card `cardId`.
    function questionRef(uint256 cardId, uint256 index) public pure returns (uint256) {
        return (cardId << 8) | index;
    }

    /// @notice Verify asks this before counting a validator's vote: true if the account has any slip on the card.
    function hasPosition(uint256 ref, address account) external view returns (bool) {
        return walletPickedMask[ref >> 8][account] != 0;
    }

    function getCard(uint256 cardId) external view returns (Card memory) {
        return cards[cardId];
    }

    function getTally(uint256 cardId) external view returns (Tally memory) {
        return tallies[cardId];
    }

    function getQuestion(uint256 cardId, uint256 index) external view returns (Question memory) {
        return questions[cardId][index];
    }

    function slipsOf(uint256 cardId) external view returns (uint256[] memory) {
        return cardSlips[cardId];
    }

    function cardSlipCount(uint256 cardId) external view returns (uint256) {
        return cardSlips[cardId].length;
    }

    function _lowestBit(uint128 x) internal pure returns (uint256 index) {
        while ((x >> index) & 1 == 0) index++;
    }

    function _popcount(uint128 x) internal pure returns (uint256 count) {
        while (x != 0) {
            x &= x - 1;
            count++;
        }
    }
}
