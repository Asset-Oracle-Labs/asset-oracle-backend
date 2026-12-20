// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

import {IVerifyRequester} from "./AssetOracleVerify.sol";

/**
 * @title AssetOracleVerifyV2
 * @notice Version 2 (next mainnet version, not deployed): exactly version 1 except audit fix D2. A dispute the
 *         validators do not decide within 7 days now keeps the proposed result (marked DISPUTE_TIMEOUT) instead of
 *         ending as INVALID, so a slow dispute can no longer turn a losing position into a free refund. Markets V7
 *         forfeits the dispute deposit in that case.
 *
 *         Version 1 notes: decides the outcome (YES, NO or INVALID) of questions asked by approved requester contracts, such as Asset
 *         Oracle Markets V5. It holds no funds: requesters keep stakes, fees and dispute deposits and act on the result.
 * @dev Do not deploy with real funds before independent review and full test coverage.
 *
 *      Rules (Asset Oracle Verify settlement rules, approved November 2026):
 *      - Five validator seats, set once by the owner; a seat can be replaced 48 hours after it is announced.
 *      - Three matching votes (same outcome and same evidence fingerprint) propose a result. Votes are counted per
 *        seat, so a replaced seat can never vote twice, and a validator can never vote on a question it holds a
 *        position in.
 *      - If no outcome can reach three votes any more, the result is proposed as INVALID at once (a split).
 *      - If three matching votes are not reached within 48 hours of the question being asked, anyone can propose
 *        INVALID (the voting deadline).
 *      - A proposed result waits out the question's challenge window (1 hour to 7 days), then anyone can finalise it.
 *      - The requester may dispute once, inside the window. Validators vote again (fresh round); three matching
 *        votes (or a split) propose a result and start a new window. A dispute not decided within 7 days ends the
 *        question final with the result that was disputed (version 2; version 1 ended it as INVALID).
 *      - A final result never changes.
 */
contract AssetOracleVerifyV2 is Ownable2Step {
    uint8 public constant SEATS = 5;
    uint8 public constant VOTES_TO_DECIDE = 3;
    uint64 public constant VOTING_PERIOD = 48 hours;
    uint64 public constant DISPUTE_TIMEOUT = 7 days;
    uint64 public constant VALIDATOR_REPLACEMENT_DELAY = 48 hours;
    uint64 public constant MIN_CHALLENGE_PERIOD = 1 hours;
    uint64 public constant MAX_CHALLENGE_PERIOD = 7 days;
    /// @notice The most votes one voteMany call may cast.
    uint256 public constant MAX_BATCH_VOTES = 25;

    /// @dev Same numbering as Asset Oracle Markets, so outcomes pass between them unchanged.
    enum Outcome { UNRESOLVED, YES, NO, INVALID }
    enum Status { NONE, VOTING, PROPOSED, DISPUTED, FINAL }
    /// @notice How the current result was reached.
    enum DecidedBy { NONE, VOTES, SPLIT, VOTING_DEADLINE, DISPUTE_TIMEOUT }

    uint8 internal constant RESOLUTION_ROUND = 0;
    uint8 internal constant DISPUTE_ROUND = 1;

    struct Question {
        address requester;
        uint256 ref;
        uint64 challengePeriod;
        uint64 askedAt;
        uint64 proposedAt;
        uint64 disputeFiledAt;
        uint64 finalizedAt;
        Status status;
        Outcome outcome;
        DecidedBy decidedBy;
        bool disputed;
        Outcome challengedOutcome;
        bytes32 evidenceHash;
        bytes32 disputeEvidenceHash;
    }

    address[5] public validators;
    mapping(address => uint8) public validatorSeat; // 1 to 5; 0 = not a validator
    bool public validatorRosterConfigured;
    mapping(uint256 => address) public pendingValidator; // per seat index 0 to 4
    mapping(uint256 => uint64) public pendingValidatorEffectiveAt;

    mapping(address => bool) public isRequester;

    uint256 public questionCount;
    mapping(uint256 => Question) private questions;
    /// @notice The question a requester opened for one of its own references (0 = none).
    mapping(address => mapping(uint256 => uint256)) public questionOf;

    /// @dev Per question and round (0 = result, 1 = dispute): each seat's vote key and the wallet that cast it.
    mapping(uint256 => mapping(uint8 => mapping(uint8 => bytes32))) private voteBySeat;
    mapping(uint256 => mapping(uint8 => mapping(uint8 => address))) private voterBySeat;
    mapping(uint256 => mapping(uint8 => mapping(bytes32 => uint8))) public voteCount;
    mapping(uint256 => mapping(uint8 => uint8)) public votesCast;
    mapping(uint256 => mapping(uint8 => uint8)) public leadingVoteCount;
    /// @notice The wallets whose votes decided each question's current result.
    mapping(uint256 => address[]) private decidingValidators;

    event ValidatorRosterConfigured(address[5] validators);
    event ValidatorReplacementAnnounced(uint256 indexed seatIndex, address indexed current, address indexed replacement, uint64 effectiveAt);
    event ValidatorReplacementCancelled(uint256 indexed seatIndex);
    event ValidatorReplaced(uint256 indexed seatIndex, address indexed previous, address indexed replacement);
    event RequesterUpdated(address indexed requester, bool enabled);
    event QuestionAsked(uint256 indexed questionId, address indexed requester, uint256 indexed ref, uint64 challengePeriod);
    event VoteSubmitted(uint256 indexed questionId, uint8 round, address indexed validator, Outcome outcome, bytes32 evidenceHash, uint8 matchingVotes);
    event ResultProposed(uint256 indexed questionId, Outcome outcome, bytes32 evidenceHash, DecidedBy decidedBy, uint8 round);
    event ResultDisputed(uint256 indexed questionId, Outcome challengedOutcome, bytes32 evidenceHash);
    event ResultFinalized(uint256 indexed questionId, Outcome outcome, bytes32 evidenceHash, DecidedBy decidedBy);

    error InvalidAddress();
    error DuplicateValidator();
    error ValidatorRosterLocked();
    error ValidatorRosterNotConfigured();
    error NoPendingReplacement();
    error ReplacementNotReady();
    error InvalidSeat();
    error NotRequester();
    error AlreadyAsked();
    error InvalidChallengePeriod();
    error QuestionNotFound();
    error InvalidStatus();
    error UnauthorizedValidator();
    error ValidatorHasPosition();
    error DuplicateVote();
    error InvalidOutcome();
    error InvalidEvidence();
    error AlreadyDisputed();
    error ChallengeWindowClosed();
    error ChallengeWindowActive();
    error DeadlineNotReached();
    error OwnershipCannotBeRenounced();
    error InvalidBatch();

    constructor(address initialOwner) Ownable(initialOwner) {
        if (initialOwner == address(0)) revert InvalidAddress();
    }

    /// @notice Ownership can only be transferred, never renounced.
    function renounceOwnership() public view override onlyOwner {
        revert OwnershipCannotBeRenounced();
    }

    // ------------------------------------------------------------------ validators

    /// @notice Set the five validators. Once only; afterwards a seat changes only through an announced replacement.
    function configureValidators(address[5] calldata accounts) external onlyOwner {
        if (validatorRosterConfigured) revert ValidatorRosterLocked();
        for (uint256 i = 0; i < SEATS; i++) {
            if (accounts[i] == address(0)) revert InvalidAddress();
            for (uint256 j = 0; j < i; j++) {
                if (accounts[i] == accounts[j]) revert DuplicateValidator();
            }
        }
        for (uint256 i = 0; i < SEATS; i++) {
            validators[i] = accounts[i];
            validatorSeat[accounts[i]] = uint8(i + 1);
        }
        validatorRosterConfigured = true;
        emit ValidatorRosterConfigured(accounts);
    }

    function isValidator(address account) public view returns (bool) {
        return validatorSeat[account] != 0;
    }

    /// @notice Version 2 (audit S1): true for a seated validator or a wallet announced to take a seat, so Markets can
    ///         refuse position transfers that would stop an incoming validator from voting.
    function isValidatorOrPending(address account) external view returns (bool) {
        if (validatorSeat[account] != 0) return true;
        for (uint256 i = 0; i < SEATS; i++) {
            if (pendingValidator[i] == account) return true;
        }
        return false;
    }

    function getValidators() external view returns (address[5] memory) {
        return validators;
    }

    /// @notice Announce a replacement for one seat; it can be applied after VALIDATOR_REPLACEMENT_DELAY.
    function announceValidatorReplacement(uint256 seatIndex, address replacement) external onlyOwner {
        if (!validatorRosterConfigured) revert ValidatorRosterNotConfigured();
        if (seatIndex >= SEATS) revert InvalidSeat();
        if (replacement == address(0)) revert InvalidAddress();
        if (isValidator(replacement)) revert DuplicateValidator();
        uint64 effectiveAt = uint64(block.timestamp) + VALIDATOR_REPLACEMENT_DELAY;
        pendingValidator[seatIndex] = replacement;
        pendingValidatorEffectiveAt[seatIndex] = effectiveAt;
        emit ValidatorReplacementAnnounced(seatIndex, validators[seatIndex], replacement, effectiveAt);
    }

    function cancelValidatorReplacement(uint256 seatIndex) external onlyOwner {
        if (seatIndex >= SEATS || pendingValidator[seatIndex] == address(0)) revert NoPendingReplacement();
        delete pendingValidator[seatIndex];
        delete pendingValidatorEffectiveAt[seatIndex];
        emit ValidatorReplacementCancelled(seatIndex);
    }

    /// @notice Apply an announced replacement once its delay has passed. Anyone may call it.
    function applyValidatorReplacement(uint256 seatIndex) external {
        if (seatIndex >= SEATS) revert NoPendingReplacement();
        address replacement = pendingValidator[seatIndex];
        if (replacement == address(0)) revert NoPendingReplacement();
        if (block.timestamp < pendingValidatorEffectiveAt[seatIndex]) revert ReplacementNotReady();
        if (isValidator(replacement)) revert DuplicateValidator();
        address previous = validators[seatIndex];
        validatorSeat[previous] = 0;
        validators[seatIndex] = replacement;
        validatorSeat[replacement] = uint8(seatIndex + 1);
        delete pendingValidator[seatIndex];
        delete pendingValidatorEffectiveAt[seatIndex];
        emit ValidatorReplaced(seatIndex, previous, replacement);
    }

    // ------------------------------------------------------------------ requesters

    function setRequester(address requester, bool enabled) external onlyOwner {
        if (requester == address(0)) revert InvalidAddress();
        isRequester[requester] = enabled;
        emit RequesterUpdated(requester, enabled);
    }

    // ------------------------------------------------------------------ questions

    /// @notice Ask for a result. One question per requester reference; voting opens at once.
    function requestResolution(uint256 ref, uint64 challengePeriod) external returns (uint256 questionId) {
        if (!isRequester[msg.sender]) revert NotRequester();
        if (!validatorRosterConfigured) revert ValidatorRosterNotConfigured();
        if (questionOf[msg.sender][ref] != 0) revert AlreadyAsked();
        if (challengePeriod < MIN_CHALLENGE_PERIOD || challengePeriod > MAX_CHALLENGE_PERIOD) revert InvalidChallengePeriod();
        questionId = ++questionCount;
        questionOf[msg.sender][ref] = questionId;
        Question storage question = questions[questionId];
        question.requester = msg.sender;
        question.ref = ref;
        question.challengePeriod = challengePeriod;
        question.askedAt = uint64(block.timestamp);
        question.status = Status.VOTING;
        emit QuestionAsked(questionId, msg.sender, ref, challengePeriod);
    }

    /// @notice A validator's vote on the result. Three matching votes propose it.
    function vote(uint256 questionId, Outcome outcome, bytes32 evidenceHash) external {
        Question storage question = _question(questionId);
        if (question.status != Status.VOTING) revert InvalidStatus();
        _castVote(questionId, question, RESOLUTION_ROUND, outcome, evidenceHash);
    }

    /// @notice "Vote on all": a validator's votes on several questions in one transaction, each exactly as vote() would
    /// cast it (same seat, same checks, same evidence rule). A question that has already left voting by the time this
    /// runs (three other validators agreed first) is skipped, so a race never undoes the other votes; any other refusal
    /// (not a validator, a second vote, a missing outcome or evidence) refuses the whole call.
    function voteMany(uint256[] calldata questionIds, Outcome[] calldata outcomes, bytes32[] calldata evidenceHashes) external {
        uint256 count = questionIds.length;
        if (count == 0 || count > MAX_BATCH_VOTES || outcomes.length != count || evidenceHashes.length != count) revert InvalidBatch();
        for (uint256 i = 0; i < count; i++) {
            Question storage question = _question(questionIds[i]);
            if (question.status != Status.VOTING) continue;
            _castVote(questionIds[i], question, RESOLUTION_ROUND, outcomes[i], evidenceHashes[i]);
        }
    }

    /// @notice A validator's vote on a disputed result (a fresh round). Three matching votes decide it.
    function voteOnDispute(uint256 questionId, Outcome outcome, bytes32 evidenceHash) external {
        Question storage question = _question(questionId);
        if (question.status != Status.DISPUTED) revert InvalidStatus();
        _castVote(questionId, question, DISPUTE_ROUND, outcome, evidenceHash);
    }

    /// @notice After 48 hours without three matching votes, anyone may propose INVALID.
    function expireVoting(uint256 questionId) external {
        Question storage question = _question(questionId);
        if (question.status != Status.VOTING) revert InvalidStatus();
        if (block.timestamp < uint256(question.askedAt) + VOTING_PERIOD) revert DeadlineNotReached();
        _propose(questionId, question, Outcome.INVALID, _reasonHash(questionId, "voting-deadline"), DecidedBy.VOTING_DEADLINE, RESOLUTION_ROUND);
    }

    /// @notice The requester disputes a proposed result: once, before its challenge window ends.
    function dispute(uint256 questionId, bytes32 evidenceHash) external {
        Question storage question = _question(questionId);
        if (msg.sender != question.requester) revert NotRequester();
        if (question.status != Status.PROPOSED) revert InvalidStatus();
        if (question.disputed) revert AlreadyDisputed();
        if (block.timestamp >= uint256(question.proposedAt) + question.challengePeriod) revert ChallengeWindowClosed();
        if (evidenceHash == bytes32(0)) revert InvalidEvidence();
        question.disputed = true;
        question.challengedOutcome = question.outcome;
        question.disputeEvidenceHash = evidenceHash;
        question.disputeFiledAt = uint64(block.timestamp);
        question.status = Status.DISPUTED;
        emit ResultDisputed(questionId, question.outcome, evidenceHash);
    }

    /// @notice A dispute validators did not decide within 7 days ends the question final with the disputed result
    ///         (audit D2). No validator decided it, so none is listed as deciding.
    function timeoutDispute(uint256 questionId) external {
        Question storage question = _question(questionId);
        if (question.status != Status.DISPUTED) revert InvalidStatus();
        if (block.timestamp < uint256(question.disputeFiledAt) + DISPUTE_TIMEOUT) revert DeadlineNotReached();
        delete decidingValidators[questionId];
        // The proposed result and its evidence stand; decidedBy records that the dispute timed out.
        question.outcome = question.challengedOutcome;
        question.decidedBy = DecidedBy.DISPUTE_TIMEOUT;
        _finalize(questionId, question);
    }

    /// @notice Once the challenge window has passed without a dispute, anyone may make the result final.
    function finalize(uint256 questionId) external {
        Question storage question = _question(questionId);
        if (question.status != Status.PROPOSED) revert InvalidStatus();
        if (block.timestamp < uint256(question.proposedAt) + question.challengePeriod) revert ChallengeWindowActive();
        _finalize(questionId, question);
    }

    // ------------------------------------------------------------------ views

    function getQuestion(uint256 questionId) external view returns (Question memory) {
        if (questions[questionId].status == Status.NONE) revert QuestionNotFound();
        return questions[questionId];
    }

    function getDecidingValidators(uint256 questionId) external view returns (address[] memory) {
        return decidingValidators[questionId];
    }

    /// @notice True for the wallet that voted in that round, and for whoever holds a seat that already voted in it.
    function hasVoted(uint256 questionId, bool disputeRound, address account) external view returns (bool) {
        uint8 round = disputeRound ? DISPUTE_ROUND : RESOLUTION_ROUND;
        for (uint8 seat = 1; seat <= SEATS; seat++) {
            if (voterBySeat[questionId][round][seat] == account) return true;
        }
        uint8 own = validatorSeat[account];
        return own != 0 && voteBySeat[questionId][round][own] != bytes32(0);
    }

    // ------------------------------------------------------------------ internal

    function _question(uint256 questionId) internal view returns (Question storage question) {
        question = questions[questionId];
        if (question.status == Status.NONE) revert QuestionNotFound();
    }

    function _castVote(uint256 questionId, Question storage question, uint8 round, Outcome outcome, bytes32 evidenceHash) internal {
        uint8 seat = validatorSeat[msg.sender];
        if (seat == 0) revert UnauthorizedValidator();
        if (outcome != Outcome.YES && outcome != Outcome.NO && outcome != Outcome.INVALID) revert InvalidOutcome();
        if (evidenceHash == bytes32(0)) revert InvalidEvidence();
        if (voteBySeat[questionId][round][seat] != bytes32(0)) revert DuplicateVote();
        if (_holdsPosition(question, msg.sender)) revert ValidatorHasPosition();

        bytes32 voteKey = keccak256(abi.encode(outcome, evidenceHash));
        voteBySeat[questionId][round][seat] = voteKey;
        voterBySeat[questionId][round][seat] = msg.sender;
        uint8 matching = ++voteCount[questionId][round][voteKey];
        uint8 cast = ++votesCast[questionId][round];
        if (matching > leadingVoteCount[questionId][round]) leadingVoteCount[questionId][round] = matching;
        emit VoteSubmitted(questionId, round, msg.sender, outcome, evidenceHash, matching);

        if (matching >= VOTES_TO_DECIDE) {
            _recordDecidingValidators(questionId, round, voteKey);
            _propose(questionId, question, outcome, evidenceHash, DecidedBy.VOTES, round);
        } else if (leadingVoteCount[questionId][round] + (SEATS - cast) < VOTES_TO_DECIDE) {
            // No outcome can reach three votes any more: waiting cannot help.
            delete decidingValidators[questionId];
            _propose(questionId, question, Outcome.INVALID, _reasonHash(questionId, "split"), DecidedBy.SPLIT, round);
        }
    }

    function _propose(uint256 questionId, Question storage question, Outcome outcome, bytes32 evidenceHash, DecidedBy decidedBy, uint8 round) internal {
        if (decidedBy != DecidedBy.VOTES) delete decidingValidators[questionId];
        question.outcome = outcome;
        question.evidenceHash = evidenceHash;
        question.decidedBy = decidedBy;
        question.proposedAt = uint64(block.timestamp);
        question.status = Status.PROPOSED;
        emit ResultProposed(questionId, outcome, evidenceHash, decidedBy, round);
    }

    function _finalize(uint256 questionId, Question storage question) internal {
        question.status = Status.FINAL;
        question.finalizedAt = uint64(block.timestamp);
        emit ResultFinalized(questionId, question.outcome, question.evidenceHash, question.decidedBy);
    }

    function _recordDecidingValidators(uint256 questionId, uint8 round, bytes32 voteKey) internal {
        delete decidingValidators[questionId];
        for (uint8 seat = 1; seat <= SEATS; seat++) {
            if (voteBySeat[questionId][round][seat] != voteKey) continue;
            decidingValidators[questionId].push(voterBySeat[questionId][round][seat]);
        }
    }

    /// @dev A requester that is a contract is asked whether the validator holds a position; one that cannot answer
    ///      (no code, or the call fails) is treated as "no position".
    function _holdsPosition(Question storage question, address account) internal view returns (bool) {
        address requester = question.requester;
        if (requester.code.length == 0) return false;
        try IVerifyRequester(requester).hasPosition(question.ref, account) returns (bool held) {
            return held;
        } catch {
            return false;
        }
    }

    /// @dev The evidence fingerprint recorded when no votes decided the result.
    function _reasonHash(uint256 questionId, string memory reason) internal pure returns (bytes32) {
        return keccak256(abi.encode("asset-oracle-verify", questionId, reason));
    }
}
