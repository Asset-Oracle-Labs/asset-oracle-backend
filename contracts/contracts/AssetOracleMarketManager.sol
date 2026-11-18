// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/**
 * @title AssetOracleMarketManager
 * @notice Testnet-first binary market escrow for Asset Oracle.
 * @dev Do not deploy with real funds before independent review and full test coverage.
 *      Token addresses are configured before the first market and cannot be changed later.
 *
 *      Version 2 (November 2026 audit):
 *      - Fees, the no-winner share, rounding dust and forfeited dispute deposits are credited to
 *        their recipient and withdrawn with `withdraw` (pull), so a recipient that a stablecoin
 *        blacklists can never freeze staking or claims.
 *      - Disputes need a refundable deposit, set per market at creation: returned when the
 *        validators change the result or fail to decide, forfeited to the treasury otherwise.
 *      - Optional minimum stake per market; the trading fee rounds up, so tiny stakes pay it too.
 *      - Validators cannot stake, `distributePayouts` skips a participant whose transfer fails
 *        instead of stopping the batch, and ownership cannot be renounced.
 *
 *      Version 3:
 *      - Two-step ownership: the new owner must accept, so a wrong address cannot take control.
 *      - Emergency pause for new markets and new stakes only; claims and refunds never pause.
 *      - The owner can replace a validator, effective 48 hours after it is announced. Votes are
 *        counted per validator seat, so a replacement can never add a second vote for one seat,
 *        and a validator can never vote on a market where it holds a position.
 *      - Automated markets need 1 validator vote; manual markets need 2 of 3. Disputes always
 *        need 2 of 3.
 *      - The validator share of the settlement fee goes to the validators whose votes decided
 *        the final result.
 *      - Anyone may send credited funds on to their owner (`withdrawFor`), and markets can be
 *        closed or finalised in batches.
 *
 *      Version 4 (pre-mainnet audit):
 *      - Both sides must have stakes: a market that closes with nothing on YES or nothing on NO
 *        (or less than the per-side minimum the owner may set) becomes refundable, and everyone
 *        gets back their stake and their trading fee in full. A market nobody joined just closes.
 *      - Trading fees are held until the market closes with both sides, then go to the treasury.
 *      - Refunds can be sent to participants by anyone (`refundFor`, `distributeRefunds`); the
 *        money can only ever go to the participant.
 *      - The validator fee goes to the wallets that actually cast the deciding votes, even if a
 *        seat is replaced between votes; `hasVoted` stays true for the wallet that voted.
 */
contract AssetOracleMarketManager is Ownable2Step, AccessControl, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant MARKET_CREATOR_ROLE = keccak256("MARKET_CREATOR_ROLE");
    bytes32 public constant ORACLE_RESOLVER_ROLE = keccak256("ORACLE_RESOLVER_ROLE");
    bytes32 public constant AUTOMATED_MARKET_CREATOR_ROLE = keccak256("AUTOMATED_MARKET_CREATOR_ROLE");

    uint256 public constant BPS = 10_000;
    uint256 public constant MAX_TRADING_FEE_BPS = 100; // fixed policy cap: 1%
    uint256 public constant MAX_SETTLEMENT_FEE_BPS = 1_000; // hard cap: 10%
    uint256 public constant VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS = 1_500; // 15% of settlement fee; treasury receives the remaining 85%
    uint64 public constant DISPUTE_RESOLUTION_TIMEOUT = 7 days;
    /// @notice Upper bound for the minimum stake and the dispute deposit, in whole tokens.
    uint256 public constant MAX_STAKE_OR_BOND_WHOLE_TOKENS = 1_000;
    /// @notice Delay between announcing and applying a validator replacement.
    uint64 public constant VALIDATOR_REPLACEMENT_DELAY = 48 hours;
    /// @notice Largest batch for closeMarkets / finalizeMarkets.
    uint256 public constant MAX_BATCH = 50;
    uint256 public constant tradingFeeBps = 100; // immutable 1%, charged in addition to stake
    uint256 public settlementFeeBps = 1_000; // 10%
    enum Stablecoin { USDC, USDT, CNGN }
    enum MarketType { MANUAL, AUTOMATED }
    enum Outcome { UNRESOLVED, YES, NO, INVALID }
    enum Status { OPEN, CLOSED, DISPUTED, SETTLED, REFUNDABLE, CANCELLED, ARBITRATION }

    struct StablecoinConfig {
        address token;
        uint8 decimals;
        bool enabled;
    }

    struct Market {
        uint256 id;
        address creator;
        MarketType marketType;
        Stablecoin stablecoin;
        string question;
        string resolutionRules;
        string evidenceSource;
        uint64 closeTime;
        uint64 challengePeriod;
        uint64 resolvedAt;
        uint256 totalYes;
        uint256 totalNo;
        uint256 totalStaked;
        Outcome outcome;
        Status status;
        bytes32 evidenceHash;
    }

    struct Position {
        uint256 yes;
        uint256 no;
        bool claimed;
    }

    mapping(Stablecoin => StablecoinConfig) public stablecoins;
    mapping(uint256 => Market) private markets;
    // Snapshot the settlement fee when a market is created so later owner changes
    // cannot alter the economics of an existing market.
    mapping(uint256 => uint256) public marketSettlementFeeBps;
    mapping(uint256 => mapping(address => Position)) public positions;
    mapping(uint256 => mapping(address => bool)) public participantRegistered;
    mapping(uint256 => uint256) public participantCountByMarket;
    mapping(uint256 => address[]) private participantsByMarket;
    mapping(uint256 => uint256) public claimCountByMarket;
    mapping(uint256 => uint256) public claimedPayoutsByMarket;
    mapping(uint256 => uint256) public retainedNoWinnerByMarket;

    /// @notice Settings applied to markets created from now on (atomic token units; 0 = none).
    mapping(Stablecoin => uint256) public minimumStake;
    mapping(Stablecoin => uint256) public disputeBond;
    /// @notice The values each market was created with; later setting changes never affect it.
    mapping(uint256 => uint256) public marketMinimumStake;
    mapping(uint256 => uint256) public marketDisputeBond;
    /// @notice The open dispute's deposit, who paid it, and which result it challenged.
    mapping(uint256 => address) public disputantByMarket;
    mapping(uint256 => uint256) public heldDisputeBondByMarket;
    mapping(uint256 => Outcome) public challengedOutcomeByMarket;
    /// @notice Amounts an account can withdraw, per token (fees, deposits returned or forfeited).
    mapping(address => mapping(address => uint256)) public withdrawable;

    uint256 public marketCount;
    bool public marketCreationStarted;

    address public treasury;
    address public validatorRewardPool;

    // Three validator seats, set before the first market (a seat can later be replaced after a
    // 48-hour notice). Automated markets resolve on 1 vote, manual markets on 2 matching votes,
    // disputes always on 2 matching votes.
    address[3] public validators;
    mapping(address => bool) public isValidator;
    /// @notice Each validator's seat, 1 to 3 (0 = not a validator).
    mapping(address => uint8) public validatorSeat;
    mapping(uint256 => mapping(uint8 => bytes32)) public resolutionVoteBySeat;
    mapping(uint256 => mapping(bytes32 => uint8)) public voteCountByKey;
    mapping(uint256 => mapping(uint8 => bytes32)) public disputeVoteBySeat;
    mapping(uint256 => mapping(bytes32 => uint8)) public disputeVoteCountByKey;
    mapping(uint256 => bool) public disputeConsensusReached;
    /// @notice The validator wallets whose votes decided each market's current result.
    mapping(uint256 => address[]) private decidingValidators;
    bool public validatorRosterConfigured;

    /// @notice Announced validator replacements, per seat index (0 to 2).
    mapping(uint256 => address) public pendingValidator;
    mapping(uint256 => uint64) public pendingValidatorEffectiveAt;

    /// @notice When true, no new markets or stakes. Claims, refunds and resolution continue.
    bool public paused;

    /// @notice Minimum net stake each side needs by closing time, for markets created from now on
    ///         (atomic units). 0 still requires at least one stake on each side.
    mapping(Stablecoin => uint256) public minimumPerSide;
    mapping(uint256 => uint256) public marketMinimumPerSide;
    /// @notice Trading fees are held per market until it closes with both sides, then go to the
    ///         treasury; if the market becomes refundable first, each participant gets theirs back.
    mapping(uint256 => mapping(address => uint256)) public tradingFeePaid;
    mapping(uint256 => uint256) public heldTradingFeeByMarket;
    mapping(uint256 => bool) public tradingFeeReleased;
    /// @notice The wallet that cast each seat's vote, so rewards follow the actual voter.
    mapping(uint256 => mapping(uint8 => address)) public resolutionVoterBySeat;
    mapping(uint256 => mapping(uint8 => address)) public disputeVoterBySeat;

    event ValidatorRosterConfigured(address validator1, address validator2, address validator3);
    event ValidatorVoteSubmitted(uint256 indexed marketId, address indexed validator, Outcome outcome, bytes32 evidenceHash, uint8 matchingVotes);
    event DisputeVoteSubmitted(uint256 indexed marketId, address indexed validator, Outcome outcome, bytes32 evidenceHash, uint8 matchingVotes);

    event StablecoinConfigured(Stablecoin indexed kind, address indexed token, uint8 decimals);
    event SettlementFeeUpdated(uint256 oldFeeBps, uint256 newFeeBps);
    event MarketCreatorUpdated(address indexed account, bool enabled);
    event OracleResolverUpdated(address indexed account, bool enabled);
    event AutomatedMarketCreatorUpdated(address indexed account, bool enabled);
    event MarketCreated(uint256 indexed marketId, address indexed creator, Stablecoin stablecoin, uint64 closeTime, string question);
    event Staked(uint256 indexed marketId, address indexed user, bool yesSide, uint256 grossAmount, uint256 fee, uint256 netAmount);
    event MarketClosed(uint256 indexed marketId);
    event MarketResolved(uint256 indexed marketId, Outcome outcome, bytes32 evidenceHash, address indexed resolver);
    event MarketDisputed(uint256 indexed marketId, address indexed disputant, bytes32 evidenceHash);
    event DisputeTimedOut(uint256 indexed marketId);
    event SettlementDustSwept(uint256 indexed marketId, uint256 amount);
    event MarketFinalized(uint256 indexed marketId, Outcome outcome);
    event Claimed(uint256 indexed marketId, address indexed user, uint256 amount);
    event Refunded(uint256 indexed marketId, address indexed user, uint256 amount);
    event PayoutBatchProcessed(uint256 indexed marketId, uint256 startIndex, uint256 endIndex, uint256 participantCount);
    event FeesDistributed(uint256 indexed marketId, uint256 validatorAmount, uint256 treasuryAmount);
    event MarketCancelled(uint256 indexed marketId, bytes32 reasonHash);
    event MinimumStakeUpdated(Stablecoin indexed kind, uint256 amount);
    event DisputeBondUpdated(Stablecoin indexed kind, uint256 amount);
    event FeeRecipientsUpdated(address treasury, address validatorRewardPool);
    event Credited(address indexed account, address indexed token, uint256 amount);
    event Withdrawn(address indexed account, address indexed token, uint256 amount);
    event DisputeBondPaid(uint256 indexed marketId, address indexed disputant, uint256 amount);
    event DisputeBondReturned(uint256 indexed marketId, address indexed disputant, uint256 amount);
    event DisputeBondForfeited(uint256 indexed marketId, address indexed disputant, uint256 amount);
    event PayoutSkipped(uint256 indexed marketId, address indexed participant);
    event PausedSet(bool paused);
    event ValidatorReplacementAnnounced(uint256 indexed seatIndex, address indexed current, address indexed replacement, uint64 effectiveAt);
    event ValidatorReplacementCancelled(uint256 indexed seatIndex);
    event ValidatorReplaced(uint256 indexed seatIndex, address indexed previous, address indexed replacement);
    event BatchItemSkipped(uint256 indexed marketId);
    /// @notice The market closed without stakes on both sides (or below the per-side minimum),
    ///         so it is refundable in full and needs no result.
    event MarketVoided(uint256 indexed marketId, uint256 totalYes, uint256 totalNo);
    event MinimumPerSideUpdated(Stablecoin indexed kind, uint256 amount);
    event TradingFeesReleased(uint256 indexed marketId, uint256 amount);

    error InvalidAddress();
    error InvalidToken();
    error TokenDecimalsMismatch();
    error StablecoinConfigurationLocked();
    error MarketNotFound();
    error InvalidMarketParameters();
    error MarketNotOpen();
    error MarketNotClosable();
    error InvalidOutcome();
    error ChallengeWindowActive();
    error ChallengeWindowClosed();
    error AlreadyClaimed();
    error NothingToClaim();
    error InvalidStatus();
    error ExactTransferRequired();
    error DisputeRequiresParticipant();
    error AlreadyDisputed();
    error ValidatorRosterNotConfigured();
    error ValidatorRosterLocked();
    error UnauthorizedValidator();
    error DuplicateValidator();
    error DuplicateVote();
    error FeeOutOfRange();
    error ValidatorCannotStake();
    error StakeBelowMinimum();
    error AmountOutOfRange();
    error OnlySelf();
    error OwnershipCannotBeRenounced();
    error Paused();
    error ValidatorHasPosition();
    error NoPendingReplacement();
    error ReplacementNotReady();
    error ParticipantNotFound();

    constructor(address initialOwner, address treasury_, address validatorRewardPool_)
        Ownable(initialOwner)
    {
        if (initialOwner == address(0) || treasury_ == address(0) || validatorRewardPool_ == address(0)) {
            revert InvalidAddress();
        }
        treasury = treasury_;
        validatorRewardPool = validatorRewardPool_;
        _grantRole(DEFAULT_ADMIN_ROLE, initialOwner);
        _grantRole(MARKET_CREATOR_ROLE, initialOwner);
        _grantRole(ORACLE_RESOLVER_ROLE, initialOwner);
        _grantRole(AUTOMATED_MARKET_CREATOR_ROLE, initialOwner);
    }

    /// @notice Ownership can only be transferred: renouncing would leave the AccessControl admin
    ///         role with the old owner and no owner for configuration.
    function renounceOwnership() public view override onlyOwner {
        revert OwnershipCannotBeRenounced();
    }

    /// @notice Keep AccessControl administration aligned with ownership. Runs when the new owner
    ///         accepts (two-step), not when the transfer is offered.
    function _transferOwnership(address newOwner) internal override {
        address previousOwner = owner();
        super._transferOwnership(newOwner);
        if (previousOwner != address(0) && newOwner != previousOwner) {
            _grantRole(DEFAULT_ADMIN_ROLE, newOwner);
            _revokeRole(DEFAULT_ADMIN_ROLE, previousOwner);

            // Ownership carries the initial owner-operated creator/resolver duties.
            // Explicitly revoke these privileges from the former owner to avoid stale authority.
            _grantRole(MARKET_CREATOR_ROLE, newOwner);
            _grantRole(ORACLE_RESOLVER_ROLE, newOwner);
            _grantRole(AUTOMATED_MARKET_CREATOR_ROLE, newOwner);
            _revokeRole(MARKET_CREATOR_ROLE, previousOwner);
            _revokeRole(ORACLE_RESOLVER_ROLE, previousOwner);
            _revokeRole(AUTOMATED_MARKET_CREATOR_ROLE, previousOwner);
        }
    }

    function configureValidators(address[3] calldata accounts) external onlyOwner {
        if (marketCreationStarted || validatorRosterConfigured) revert ValidatorRosterLocked();
        for (uint256 i = 0; i < 3; i++) {
            if (accounts[i] == address(0)) revert InvalidAddress();
            for (uint256 j = 0; j < i; j++) {
                if (accounts[i] == accounts[j]) revert DuplicateValidator();
            }
        }
        for (uint256 i = 0; i < 3; i++) {
            validators[i] = accounts[i];
            isValidator[accounts[i]] = true;
            validatorSeat[accounts[i]] = uint8(i + 1);
        }
        validatorRosterConfigured = true;
        emit ValidatorRosterConfigured(accounts[0], accounts[1], accounts[2]);
    }

    /// @notice Announce a validator replacement. It can be applied after VALIDATOR_REPLACEMENT_DELAY,
    ///         giving everyone time to see it coming.
    function announceValidatorReplacement(uint256 seatIndex, address replacement) external onlyOwner {
        if (!validatorRosterConfigured) revert ValidatorRosterNotConfigured();
        if (seatIndex > 2) revert InvalidMarketParameters();
        if (replacement == address(0)) revert InvalidAddress();
        if (isValidator[replacement]) revert DuplicateValidator();
        uint64 effectiveAt = uint64(block.timestamp) + VALIDATOR_REPLACEMENT_DELAY;
        pendingValidator[seatIndex] = replacement;
        pendingValidatorEffectiveAt[seatIndex] = effectiveAt;
        emit ValidatorReplacementAnnounced(seatIndex, validators[seatIndex], replacement, effectiveAt);
    }

    function cancelValidatorReplacement(uint256 seatIndex) external onlyOwner {
        if (seatIndex > 2 || pendingValidator[seatIndex] == address(0)) revert NoPendingReplacement();
        delete pendingValidator[seatIndex];
        delete pendingValidatorEffectiveAt[seatIndex];
        emit ValidatorReplacementCancelled(seatIndex);
    }

    /// @notice Apply an announced replacement once its delay has passed. Anyone may call it.
    function applyValidatorReplacement(uint256 seatIndex) external {
        if (seatIndex > 2) revert NoPendingReplacement();
        address replacement = pendingValidator[seatIndex];
        if (replacement == address(0)) revert NoPendingReplacement();
        if (block.timestamp < pendingValidatorEffectiveAt[seatIndex]) revert ReplacementNotReady();
        if (isValidator[replacement]) revert DuplicateValidator();
        address previous = validators[seatIndex];
        isValidator[previous] = false;
        validatorSeat[previous] = 0;
        validators[seatIndex] = replacement;
        isValidator[replacement] = true;
        validatorSeat[replacement] = uint8(seatIndex + 1);
        delete pendingValidator[seatIndex];
        delete pendingValidatorEffectiveAt[seatIndex];
        emit ValidatorReplaced(seatIndex, previous, replacement);
    }

    /// @notice Stop or allow new markets and new stakes. Never affects claims or refunds.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function configureStablecoin(Stablecoin kind, address token, uint8 expectedDecimals) external onlyOwner {
        if (marketCreationStarted) revert StablecoinConfigurationLocked();
        if (token == address(0) || token.code.length == 0) revert InvalidToken();
        if (expectedDecimals == 0 || expectedDecimals > 18) revert TokenDecimalsMismatch();
        try IERC20Metadata(token).decimals() returns (uint8 actualDecimals) {
            if (actualDecimals != expectedDecimals) revert TokenDecimalsMismatch();
        } catch {
            revert InvalidToken();
        }
        stablecoins[kind] = StablecoinConfig(token, expectedDecimals, true);
        emit StablecoinConfigured(kind, token, expectedDecimals);
    }

    function setMarketCreator(address account, bool enabled) external onlyOwner {
        if (account == address(0)) revert InvalidAddress();
        if (enabled) _grantRole(MARKET_CREATOR_ROLE, account);
        else _revokeRole(MARKET_CREATOR_ROLE, account);
        emit MarketCreatorUpdated(account, enabled);
    }

    function setOracleResolver(address account, bool enabled) external onlyOwner {
        if (account == address(0)) revert InvalidAddress();
        if (enabled) _grantRole(ORACLE_RESOLVER_ROLE, account);
        else _revokeRole(ORACLE_RESOLVER_ROLE, account);
        emit OracleResolverUpdated(account, enabled);
    }

    /// @notice Restrict automated market creation to the trusted automation service and owner.
    function setAutomatedMarketCreator(address account, bool enabled) external onlyOwner {
        if (account == address(0)) revert InvalidAddress();
        if (enabled) _grantRole(AUTOMATED_MARKET_CREATOR_ROLE, account);
        else _revokeRole(AUTOMATED_MARKET_CREATOR_ROLE, account);
        emit AutomatedMarketCreatorUpdated(account, enabled);
    }

    /// @notice Where future fees are credited. Amounts already credited stay with their account.
    function setFeeRecipients(address treasury_, address validatorPool_) external onlyOwner {
        if (treasury_ == address(0) || validatorPool_ == address(0)) revert InvalidAddress();
        treasury = treasury_;
        validatorRewardPool = validatorPool_;
        emit FeeRecipientsUpdated(treasury_, validatorPool_);
    }

    /// @notice Minimum stake for markets created from now on, in atomic units (0 = none).
    function setMinimumStake(Stablecoin kind, uint256 amount) external onlyOwner {
        _checkStakeOrBondAmount(kind, amount);
        minimumStake[kind] = amount;
        emit MinimumStakeUpdated(kind, amount);
    }

    /// @notice Minimum each side needs by closing time, for markets created from now on, in
    ///         atomic units. 0 = at least one stake on each side.
    function setMinimumPerSide(Stablecoin kind, uint256 amount) external onlyOwner {
        _checkStakeOrBondAmount(kind, amount);
        minimumPerSide[kind] = amount;
        emit MinimumPerSideUpdated(kind, amount);
    }

    /// @notice Dispute deposit for markets created from now on, in atomic units (0 = none).
    function setDisputeBond(Stablecoin kind, uint256 amount) external onlyOwner {
        _checkStakeOrBondAmount(kind, amount);
        disputeBond[kind] = amount;
        emit DisputeBondUpdated(kind, amount);
    }

    function _checkStakeOrBondAmount(Stablecoin kind, uint256 amount) internal view {
        StablecoinConfig memory tokenConfig = stablecoins[kind];
        if (!tokenConfig.enabled) revert InvalidToken();
        if (amount > MAX_STAKE_OR_BOND_WHOLE_TOKENS * (10 ** uint256(tokenConfig.decimals))) revert AmountOutOfRange();
    }

    /// @notice Withdraw everything credited to the caller in `token`.
    function withdraw(address token) external nonReentrant {
        _withdraw(msg.sender, token);
    }

    /// @notice Send everything credited to `account` in `token` to that account. Anyone may call
    ///         it (for example the bot); the funds can only ever go to their owner.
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

    function _credit(address account, IERC20 token, uint256 amount) internal {
        if (amount == 0) return;
        withdrawable[account][address(token)] += amount;
        emit Credited(account, address(token), amount);
    }

    function setSettlementFeeBps(uint256 newFeeBps) external onlyOwner {
        if (newFeeBps > MAX_SETTLEMENT_FEE_BPS) revert FeeOutOfRange();
        uint256 oldFeeBps = settlementFeeBps;
        settlementFeeBps = newFeeBps;
        emit SettlementFeeUpdated(oldFeeBps, newFeeBps);
    }

    /// @notice Create a manually proposed market. Manual markets need 2 of 3 validator votes.
    function createMarket(
        Stablecoin stablecoin,
        string calldata question,
        string calldata resolutionRules,
        string calldata evidenceSource,
        uint64 closeTime,
        uint64 challengePeriod
    ) external onlyRole(MARKET_CREATOR_ROLE) returns (uint256 marketId) {
        return _createMarket(MarketType.MANUAL, stablecoin, question, resolutionRules, evidenceSource, closeTime, challengePeriod);
    }

    /// @notice Create an automated market only through the trusted automation role or owner.
    ///         Automated markets need 1 validator vote; a dispute still needs 2 of 3.
    function createAutomatedMarket(
        Stablecoin stablecoin,
        string calldata question,
        string calldata resolutionRules,
        string calldata evidenceSource,
        uint64 closeTime,
        uint64 challengePeriod
    ) external onlyRole(AUTOMATED_MARKET_CREATOR_ROLE) returns (uint256 marketId) {
        return _createMarket(MarketType.AUTOMATED, stablecoin, question, resolutionRules, evidenceSource, closeTime, challengePeriod);
    }

    function _createMarket(
        MarketType marketType,
        Stablecoin stablecoin,
        string calldata question,
        string calldata resolutionRules,
        string calldata evidenceSource,
        uint64 closeTime,
        uint64 challengePeriod
    ) internal returns (uint256 marketId) {
        if (paused) revert Paused();
        if (!validatorRosterConfigured) revert ValidatorRosterNotConfigured();
        StablecoinConfig memory tokenConfig = stablecoins[stablecoin];
        if (!tokenConfig.enabled) revert InvalidToken();
        if (
            bytes(question).length < 12 || bytes(resolutionRules).length < 20 ||
            bytes(evidenceSource).length == 0 || closeTime <= block.timestamp ||
            challengePeriod < 1 hours || challengePeriod > 7 days
        ) revert InvalidMarketParameters();

        marketCreationStarted = true;
        marketId = ++marketCount;
        markets[marketId] = Market({
            id: marketId,
            creator: msg.sender,
            marketType: marketType,
            stablecoin: stablecoin,
            question: question,
            resolutionRules: resolutionRules,
            evidenceSource: evidenceSource,
            closeTime: closeTime,
            challengePeriod: challengePeriod,
            resolvedAt: 0,
            totalYes: 0,
            totalNo: 0,
            totalStaked: 0,
            outcome: Outcome.UNRESOLVED,
            status: Status.OPEN,
            evidenceHash: bytes32(0)
        });
        marketSettlementFeeBps[marketId] = settlementFeeBps;
        marketMinimumStake[marketId] = minimumStake[stablecoin];
        marketDisputeBond[marketId] = disputeBond[stablecoin];
        marketMinimumPerSide[marketId] = minimumPerSide[stablecoin];
        emit MarketCreated(marketId, msg.sender, stablecoin, closeTime, question);
    }

    /// @notice stakeAmount is the user's actual stake; trading fee is charged separately.
    /// @dev Caller must approve stakeAmount + fee. Position accounting is never reduced by the fee.
    function stake(uint256 marketId, bool yesSide, uint256 stakeAmount) external nonReentrant {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (paused) revert Paused();
        if (market.status != Status.OPEN || block.timestamp >= market.closeTime) revert MarketNotOpen();
        if (stakeAmount == 0) revert InvalidMarketParameters();
        // Validators decide outcomes, so they may not hold positions.
        if (isValidator[msg.sender]) revert ValidatorCannotStake();
        if (stakeAmount < marketMinimumStake[marketId]) revert StakeBelowMinimum();

        StablecoinConfig memory tokenConfig = stablecoins[market.stablecoin];
        IERC20 token = IERC20(tokenConfig.token);
        // Rounded up, so splitting a stake into tiny pieces cannot avoid the fee.
        uint256 tradingFee = (stakeAmount * tradingFeeBps + BPS - 1) / BPS;
        uint256 totalDue = stakeAmount + tradingFee;
        uint256 beforeBalance = token.balanceOf(address(this));
        token.safeTransferFrom(msg.sender, address(this), totalDue);
        uint256 received = token.balanceOf(address(this)) - beforeBalance;
        if (received != totalDue) revert ExactTransferRequired();

        Position storage position = positions[marketId][msg.sender];
        if (!participantRegistered[marketId][msg.sender]) {
            participantRegistered[marketId][msg.sender] = true;
            participantCountByMarket[marketId]++;
            participantsByMarket[marketId].push(msg.sender);
        }
        if (yesSide) {
            position.yes += stakeAmount;
            market.totalYes += stakeAmount;
        } else {
            position.no += stakeAmount;
            market.totalNo += stakeAmount;
        }
        market.totalStaked += stakeAmount;

        // Held until the market closes with both sides; refunded with the stake otherwise.
        tradingFeePaid[marketId][msg.sender] += tradingFee;
        heldTradingFeeByMarket[marketId] += tradingFee;
        emit Staked(marketId, msg.sender, yesSide, stakeAmount, tradingFee, stakeAmount);
    }

    /// @notice Close several markets in one transaction; a market that cannot be closed is skipped.
    function closeMarkets(uint256[] calldata marketIds) external {
        if (marketIds.length == 0 || marketIds.length > MAX_BATCH) revert InvalidMarketParameters();
        for (uint256 i = 0; i < marketIds.length; i++) {
            try this.closeMarket(marketIds[i]) {} catch { emit BatchItemSkipped(marketIds[i]); }
        }
    }

    /// @notice Finalise several markets in one transaction; a market that is not ready is skipped.
    function finalizeMarkets(uint256[] calldata marketIds) external {
        if (marketIds.length == 0 || marketIds.length > MAX_BATCH) revert InvalidMarketParameters();
        for (uint256 i = 0; i < marketIds.length; i++) {
            try this.finalizeMarket(marketIds[i]) {} catch { emit BatchItemSkipped(marketIds[i]); }
        }
    }

    function closeMarket(uint256 marketId) external {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.OPEN) revert InvalidStatus();
        if (block.timestamp < market.closeTime) revert MarketNotClosable();
        // Once staking has closed by time, anyone may close the market so abandoned
        // markets can enter the unresolved-refund path without creator/owner intervention.
        market.status = Status.CLOSED;
        emit MarketClosed(marketId);
        uint256 minimumSide = marketMinimumPerSide[marketId];
        if (market.totalYes == 0 || market.totalNo == 0 || market.totalYes < minimumSide || market.totalNo < minimumSide) {
            // Not both sides: no result is needed, and everyone is refunded in full.
            market.status = Status.REFUNDABLE;
            emit MarketVoided(marketId, market.totalYes, market.totalNo);
            return;
        }
        _releaseTradingFees(marketId, market);
    }

    /// @dev The market closed with both sides: its held trading fees go to the treasury.
    function _releaseTradingFees(uint256 marketId, Market storage market) internal {
        if (tradingFeeReleased[marketId]) return;
        tradingFeeReleased[marketId] = true;
        uint256 amount = heldTradingFeeByMarket[marketId];
        heldTradingFeeByMarket[marketId] = 0;
        _credit(treasury, IERC20(stablecoins[market.stablecoin].token), amount);
        emit TradingFeesReleased(marketId, amount);
    }

    /// @notice Each validator seat may vote once. Automated markets resolve on 1 vote, manual
    ///         markets on 2 matching votes. The result then waits out the challenge period.
    function resolveMarket(uint256 marketId, Outcome outcome, bytes32 evidenceHash) external {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.CLOSED) revert InvalidStatus();
        uint8 seat = _voterSeat(marketId);
        if (outcome != Outcome.YES && outcome != Outcome.NO && outcome != Outcome.INVALID) revert InvalidOutcome();
        if (evidenceHash == bytes32(0)) revert InvalidMarketParameters();
        if (resolutionVoteBySeat[marketId][seat] != bytes32(0)) revert DuplicateVote();

        bytes32 voteKey = keccak256(abi.encode(outcome, evidenceHash));
        resolutionVoteBySeat[marketId][seat] = voteKey;
        resolutionVoterBySeat[marketId][seat] = msg.sender;
        uint8 matchingVotes = ++voteCountByKey[marketId][voteKey];
        emit ValidatorVoteSubmitted(marketId, msg.sender, outcome, evidenceHash, matchingVotes);

        uint8 requiredVotes = market.marketType == MarketType.AUTOMATED ? 1 : 2;
        if (matchingVotes < requiredVotes) return;
        _recordDecidingValidators(marketId, voteKey, false);
        market.outcome = outcome;
        market.evidenceHash = evidenceHash;
        market.resolvedAt = uint64(block.timestamp);
        // Initial consensus starts the challenge period. Payouts remain locked until
        // the challenge period elapses and anyone finalizes the market.
        market.status = Status.DISPUTED;
        emit MarketResolved(marketId, outcome, evidenceHash, msg.sender);
    }

    function disputeResolution(uint256 marketId, bytes32 evidenceHash) external nonReentrant {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.DISPUTED) revert InvalidStatus();
        if (disputeFiledByMarket[marketId]) revert AlreadyDisputed();
        if (block.timestamp >= uint256(market.resolvedAt) + market.challengePeriod) revert ChallengeWindowClosed();
        Position memory position = positions[marketId][msg.sender];
        if (position.yes == 0 && position.no == 0) revert DisputeRequiresParticipant();
        if (evidenceHash == bytes32(0)) revert InvalidMarketParameters();
        disputeFiledByMarket[marketId] = true;
        uint256 bond = marketDisputeBond[marketId];
        if (bond > 0) {
            IERC20 token = IERC20(stablecoins[market.stablecoin].token);
            uint256 beforeBalance = token.balanceOf(address(this));
            token.safeTransferFrom(msg.sender, address(this), bond);
            if (token.balanceOf(address(this)) - beforeBalance != bond) revert ExactTransferRequired();
            heldDisputeBondByMarket[marketId] = bond;
            emit DisputeBondPaid(marketId, msg.sender, bond);
        }
        disputantByMarket[marketId] = msg.sender;
        challengedOutcomeByMarket[marketId] = market.outcome;
        market.status = Status.ARBITRATION;
        market.resolvedAt = uint64(block.timestamp); // Start the seven-day arbitration timeout when the dispute is filed.
        market.evidenceHash = evidenceHash;
        emit MarketDisputed(marketId, msg.sender, evidenceHash);
    }

    /// @notice A disputed result is adjudicated by the same 2-of-3 validator consensus.
    function resolveDispute(uint256 marketId, Outcome outcome, bytes32 evidenceHash) external {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.ARBITRATION) revert InvalidStatus();
        uint8 seat = _voterSeat(marketId);
        if (outcome != Outcome.YES && outcome != Outcome.NO && outcome != Outcome.INVALID) revert InvalidOutcome();
        if (evidenceHash == bytes32(0)) revert InvalidMarketParameters();
        if (disputeVoteBySeat[marketId][seat] != bytes32(0)) revert DuplicateVote();

        bytes32 voteKey = keccak256(abi.encode(outcome, evidenceHash));
        disputeVoteBySeat[marketId][seat] = voteKey;
        disputeVoterBySeat[marketId][seat] = msg.sender;
        uint8 matchingVotes = ++disputeVoteCountByKey[marketId][voteKey];
        emit DisputeVoteSubmitted(marketId, msg.sender, outcome, evidenceHash, matchingVotes);
        if (matchingVotes < 2) return; // Disputes always need 2 of 3.

        disputeConsensusReached[marketId] = true;
        _recordDecidingValidators(marketId, voteKey, true);
        // The deposit comes back when the validators change the result, and goes to the treasury
        // when they confirm the result that was challenged.
        _settleDisputeBond(marketId, market, outcome != challengedOutcomeByMarket[marketId]);
        market.outcome = outcome;
        market.evidenceHash = evidenceHash;
        market.resolvedAt = uint64(block.timestamp);
        market.status = Status.DISPUTED;
        emit MarketResolved(marketId, outcome, evidenceHash, msg.sender);
    }

    /// @notice Anyone may unlock refunds if owner adjudication does not occur within seven days.
    function refundDisputedTimeout(uint256 marketId) external {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.ARBITRATION) revert InvalidStatus();
        if (block.timestamp < uint256(market.resolvedAt) + DISPUTE_RESOLUTION_TIMEOUT) revert ChallengeWindowActive();
        if (disputeConsensusReached[marketId]) revert InvalidStatus();
        market.status = Status.REFUNDABLE;
        // The validators did not decide in time; the disputant is not penalised.
        _settleDisputeBond(marketId, market, true);
        emit DisputeTimedOut(marketId);
    }

    /// @dev The caller's validator seat. A validator may not vote on a market it has a stake in.
    function _voterSeat(uint256 marketId) internal view returns (uint8 seat) {
        seat = validatorSeat[msg.sender];
        if (seat == 0) revert UnauthorizedValidator();
        Position memory position = positions[marketId][msg.sender];
        if (position.yes != 0 || position.no != 0) revert ValidatorHasPosition();
    }

    /// @dev Remember which wallets' votes decided the result; they share the validator fee. The
    ///      wallet that actually voted is used, even if its seat was replaced since.
    function _recordDecidingValidators(uint256 marketId, bytes32 voteKey, bool disputeRound) internal {
        delete decidingValidators[marketId];
        for (uint8 seat = 1; seat <= 3; seat++) {
            bytes32 vote = disputeRound ? disputeVoteBySeat[marketId][seat] : resolutionVoteBySeat[marketId][seat];
            if (vote != voteKey) continue;
            address voter = disputeRound ? disputeVoterBySeat[marketId][seat] : resolutionVoterBySeat[marketId][seat];
            decidingValidators[marketId].push(voter);
        }
    }

    /// @notice True for the wallet that voted on the market's result, and for whoever holds a
    ///         seat that has already voted (that seat cannot vote again).
    function hasVoted(uint256 marketId, address account) external view returns (bool) {
        return _hasVoted(marketId, account, false);
    }

    /// @notice The same, for the market's dispute.
    function hasVotedOnDispute(uint256 marketId, address account) external view returns (bool) {
        return _hasVoted(marketId, account, true);
    }

    function _hasVoted(uint256 marketId, address account, bool disputeRound) internal view returns (bool) {
        if (account == address(0)) return false;
        uint8 seat = validatorSeat[account];
        if (seat != 0) {
            bytes32 vote = disputeRound ? disputeVoteBySeat[marketId][seat] : resolutionVoteBySeat[marketId][seat];
            if (vote != bytes32(0)) return true;
        }
        for (uint8 s = 1; s <= 3; s++) {
            address voter = disputeRound ? disputeVoterBySeat[marketId][s] : resolutionVoterBySeat[marketId][s];
            if (voter == account) return true;
        }
        return false;
    }

    function getDecidingValidators(uint256 marketId) external view returns (address[] memory) {
        return decidingValidators[marketId];
    }

    function _settleDisputeBond(uint256 marketId, Market storage market, bool returnToDisputant) internal {
        uint256 bond = heldDisputeBondByMarket[marketId];
        if (bond == 0) return;
        heldDisputeBondByMarket[marketId] = 0;
        IERC20 token = IERC20(stablecoins[market.stablecoin].token);
        address disputant = disputantByMarket[marketId];
        if (returnToDisputant) {
            _credit(disputant, token, bond);
            emit DisputeBondReturned(marketId, disputant, bond);
        } else {
            _credit(treasury, token, bond);
            emit DisputeBondForfeited(marketId, disputant, bond);
        }
    }

    function finalizeMarket(uint256 marketId) external {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.DISPUTED) revert InvalidStatus();
        if (block.timestamp < uint256(market.resolvedAt) + market.challengePeriod) revert ChallengeWindowActive();
        market.status = Status.SETTLED;
        emit MarketFinalized(marketId, market.outcome);
    }

    function claim(uint256 marketId) external nonReentrant {
        _claimFor(marketId, msg.sender);
    }

    /// @notice Distribute payouts to a bounded slice of participants after 2-of-3 consensus.
    /// @dev Anyone may call this repeatedly; already-claimed participants are skipped.
    function distributePayouts(uint256 marketId, uint256 startIndex, uint256 batchSize) external nonReentrant {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.SETTLED) revert InvalidStatus();
        if (batchSize == 0 || batchSize > 50) revert InvalidMarketParameters();

        address[] storage participants = participantsByMarket[marketId];
        uint256 count = participants.length;
        if (startIndex >= count) revert InvalidMarketParameters();
        uint256 endIndex = startIndex + batchSize;
        if (endIndex > count) endIndex = count;

        for (uint256 i = startIndex; i < endIndex; i++) {
            address participant = participants[i];
            if (!positions[marketId][participant].claimed) {
                // A participant whose transfer fails (for example a blacklisted address) is
                // skipped and can claim later; it never stops payouts to everyone else.
                try this.claimForParticipant(marketId, participant) {
                } catch {
                    emit PayoutSkipped(marketId, participant);
                }
            }
        }
        emit PayoutBatchProcessed(marketId, startIndex, endIndex, count);
    }

    /// @dev Only callable by this contract, from `distributePayouts` (which holds the reentrancy
    ///      lock), so a failing payout can be caught and rolled back on its own.
    function claimForParticipant(uint256 marketId, address participant) external {
        if (msg.sender != address(this)) revert OnlySelf();
        _claimFor(marketId, participant);
    }

    function getParticipantAt(uint256 marketId, uint256 index) external view returns (address) {
        if (markets[marketId].id == 0) revert MarketNotFound();
        return participantsByMarket[marketId][index];
    }

    function _claimFor(uint256 marketId, address user) internal {

        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.SETTLED) revert InvalidStatus();
        Position storage position = positions[marketId][user];
        if (position.claimed) revert AlreadyClaimed();
        if (position.yes == 0 && position.no == 0) revert NothingToClaim();
        uint256 amount;
        IERC20 token = IERC20(stablecoins[market.stablecoin].token);

        if (market.outcome == Outcome.INVALID) {
            amount = position.yes + position.no;
            if (amount == 0) revert NothingToClaim();
            position.claimed = true;
            claimedPayoutsByMarket[marketId] += amount;
            token.safeTransfer(user, amount);
            emit Refunded(marketId, user, amount);
            _recordSettlementClaim(marketId, market, token);
            return;
        }

        uint256 winningPool = market.outcome == Outcome.YES ? market.totalYes : market.totalNo;
        if (winningPool == 0) {
            // No winning-side position: refund 75% of each participant's net stake.
            // Retain 25% of the market's net stake for Treasury, once.
            uint256 userNetStake = position.yes + position.no;
            if (userNetStake == 0) revert NothingToClaim();
            amount = (userNetStake * 7_500) / BPS;
            position.claimed = true;
            claimedPayoutsByMarket[marketId] += amount;
            if (!feesPaid[marketId]) {
                feesPaid[marketId] = true;
                uint256 retainedAmount = (market.totalStaked * 2_500) / BPS;
                retainedNoWinnerByMarket[marketId] = retainedAmount;
                _credit(treasury, token, retainedAmount);
                emit FeesDistributed(marketId, 0, retainedAmount);
            }
            if (amount > 0) token.safeTransfer(user, amount);
            emit Refunded(marketId, user, amount);
            _recordSettlementClaim(marketId, market, token);
            return;
        }

        uint256 fee = (market.totalStaked * marketSettlementFeeBps[marketId]) / BPS;
        uint256 validatorFee = (fee * VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS) / BPS;
        uint256 treasuryFee = fee - validatorFee;
        uint256 userWinningStake = market.outcome == Outcome.YES ? position.yes : position.no;
        if (userWinningStake == 0) {
            position.claimed = true;
            _recordSettlementClaim(marketId, market, token);
            return;
        }

        amount = (userWinningStake * (market.totalStaked - fee)) / winningPool;
        position.claimed = true;
        claimedPayoutsByMarket[marketId] += amount;
        // Fees are disbursed once, on the first winning claim; no arbitrary admin withdrawal exists.
        if (market.totalStaked > 0 && !feesPaid[marketId]) {
            feesPaid[marketId] = true;
            _creditValidatorFee(marketId, token, validatorFee);
            _credit(treasury, token, treasuryFee);
            emit FeesDistributed(marketId, validatorFee, treasuryFee);
        }
        token.safeTransfer(user, amount);
        emit Claimed(marketId, user, amount);
        _recordSettlementClaim(marketId, market, token);
    }

    /// @dev Split the validator fee equally between the deciding validators; any remainder, or the
    ///      whole fee if none were recorded, goes to the validator reward pool.
    function _creditValidatorFee(uint256 marketId, IERC20 token, uint256 validatorFee) internal {
        address[] storage deciders = decidingValidators[marketId];
        uint256 count = deciders.length;
        if (count == 0) {
            _credit(validatorRewardPool, token, validatorFee);
            return;
        }
        uint256 share = validatorFee / count;
        for (uint256 i = 0; i < count; i++) _credit(deciders[i], token, share);
        _credit(validatorRewardPool, token, validatorFee - share * count);
    }

    function _recordSettlementClaim(uint256 marketId, Market storage market, IERC20 token) internal {
        claimCountByMarket[marketId]++;
        if (claimCountByMarket[marketId] != participantCountByMarket[marketId]) return;
        if (market.outcome == Outcome.INVALID) return;

        uint256 winningPool = market.outcome == Outcome.YES ? market.totalYes : market.totalNo;
        uint256 accounted;
        if (winningPool == 0) {
            // No-winner policy: participants receive 75% of their individual net stake;
            // Treasury retains 25% of total net stake plus any unclaimable rounding remainder.
            accounted = claimedPayoutsByMarket[marketId] + retainedNoWinnerByMarket[marketId];
        } else {
            uint256 settlementFee = (market.totalStaked * marketSettlementFeeBps[marketId]) / BPS;
            accounted = claimedPayoutsByMarket[marketId] + settlementFee;
        }
        if (accounted > market.totalStaked) revert InvalidMarketParameters();
        uint256 dust = market.totalStaked - accounted;
        if (dust > 0) {
            _credit(treasury, token, dust);
            emit SettlementDustSwept(marketId, dust);
        }
    }

    mapping(uint256 => bool) public feesPaid;
    mapping(uint256 => bool) public disputeFiledByMarket;
    function cancelMarket(uint256 marketId, bytes32 reasonHash) external onlyOwner {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.OPEN) revert InvalidStatus();
        market.status = Status.CANCELLED;
        market.evidenceHash = reasonHash;
        emit MarketCancelled(marketId, reasonHash);
    }

    /// @notice Allows users to recover their net stake if a closed market is never resolved.
    /// @dev This path charges no settlement fee and cannot be used before the resolution timeout.
    function refundTimedOutMarket(uint256 marketId) external {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.CLOSED) revert InvalidStatus();
        if (block.timestamp < uint256(market.closeTime) + market.challengePeriod) revert ChallengeWindowActive();
        market.status = Status.REFUNDABLE;
    }

    function refundCancelled(uint256 marketId) external nonReentrant {
        _refund(marketId, msg.sender);
    }

    /// @notice Send a participant's refund to them. Anyone may call it (for example the bot); the
    ///         money can only ever go to the participant.
    function refundFor(uint256 marketId, address participant) external nonReentrant {
        _refund(marketId, participant);
    }

    /// @notice Refund a bounded slice of participants. A participant whose transfer fails is
    ///         skipped and can still be refunded later.
    function distributeRefunds(uint256 marketId, uint256 startIndex, uint256 batchSize) external nonReentrant {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.CANCELLED && market.status != Status.REFUNDABLE) revert InvalidStatus();
        if (batchSize == 0 || batchSize > 50) revert InvalidMarketParameters();
        address[] storage participants = participantsByMarket[marketId];
        uint256 count = participants.length;
        if (startIndex >= count) revert InvalidMarketParameters();
        uint256 endIndex = startIndex + batchSize;
        if (endIndex > count) endIndex = count;
        for (uint256 i = startIndex; i < endIndex; i++) {
            address participant = participants[i];
            if (positions[marketId][participant].claimed) continue;
            try this.refundForParticipant(marketId, participant) {
            } catch {
                emit PayoutSkipped(marketId, participant);
            }
        }
        emit PayoutBatchProcessed(marketId, startIndex, endIndex, count);
    }

    /// @dev Only callable by this contract, from `distributeRefunds` (which holds the lock).
    function refundForParticipant(uint256 marketId, address participant) external {
        if (msg.sender != address(this)) revert OnlySelf();
        _refund(marketId, participant);
    }

    /// @dev Stake back, plus the trading fee if it was never released to the treasury (the market
    ///      was cancelled, or closed without both sides).
    function _refund(uint256 marketId, address participant) internal {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.CANCELLED && market.status != Status.REFUNDABLE) revert InvalidStatus();
        if (participant == address(0) || !participantRegistered[marketId][participant]) revert ParticipantNotFound();
        Position storage position = positions[marketId][participant];
        if (position.claimed) revert AlreadyClaimed();
        uint256 amount = position.yes + position.no;
        if (amount == 0) revert NothingToClaim();
        position.claimed = true;
        if (!tradingFeeReleased[marketId]) {
            uint256 fee = tradingFeePaid[marketId][participant];
            if (fee > 0) {
                tradingFeePaid[marketId][participant] = 0;
                heldTradingFeeByMarket[marketId] -= fee;
                amount += fee;
            }
        }
        IERC20(stablecoins[market.stablecoin].token).safeTransfer(participant, amount);
        emit Refunded(marketId, participant, amount);
    }

    function getMarket(uint256 marketId) external view returns (Market memory) {
        if (markets[marketId].id == 0) revert MarketNotFound();
        return markets[marketId];
    }

    function getPosition(uint256 marketId, address user) external view returns (Position memory) {
        if (markets[marketId].id == 0) revert MarketNotFound();
        return positions[marketId][user];
    }
}
