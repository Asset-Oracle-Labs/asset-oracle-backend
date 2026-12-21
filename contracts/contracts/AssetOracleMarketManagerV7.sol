// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IVerifyRequester} from "./AssetOracleVerify.sol";
import {AssetOracleVerifyV2 as AssetOracleVerify} from "./AssetOracleVerifyV2.sol";

/**
 * @title AssetOracleMarketManagerV7
 * @notice Binary market escrow for Asset Oracle Markets, version 7 (next mainnet version, not deployed). Version 6 plus:
 *         (1) agent allowances: `stakeFor`, callable only by the Agent Allowance contract set once
 *         by the owner, put a stake in the person's own name while the Agent Allowance contract pays it from that
 *         person's wallet within the limits they signed; (2) audit fixes D2 (a dispute that times out keeps the
 *         proposed result and the deposit is forfeited), D9 (the dispute deposit grows with the market, and the
 *         disputant needs a stake of their own) and D11 (the owner can cancel only before closing time).
 *
 *         Rewards update (21 Dec 2026, approved by the founder): trading fee 2% of each stake (was 1%), default
 *         settlement fee 5% of the losing side (was 10%), and 40% of each released trading fee to the rewards pot
 *         (ambassador and affiliate referral shares, paid weekly). The settlement fee and other fees are never shared.
 *
 *         Version 6 notes: version 5 plus, approved by the owner on
 *         7 December 2026: (1) creator fee sharing: 20% of a market's trading fee goes to the market's creator;
 *         (2) transferable positions: a holder (or an operator the holder approves, such as the position exchange) can
 *         move part or all of a position to another wallet while the market is open, which gives cash out early and
 *         limit orders. Everything else is exactly as version 5.
 *
 *         Version 5 notes, unchanged: staking, fees, dispute deposits and payouts work as in version 4; results come
 *         from Asset Oracle Verify instead of validators inside this contract.
 * @dev Do not deploy with real funds before independent review and full test coverage.
 *
 *      Version 5 (November 2026), changes from version 4:
 *      - No validators here. When a market closes with both sides, it asks Asset Oracle Verify for the result
 *        (five validators, three matching votes; split, 48-hour voting deadline, one dispute, 7-day dispute timeout).
 *      - A participant disputes through this contract, which takes the deposit and forwards the dispute to Verify.
 *        The deposit comes back when the result changes or Verify's validators fail to decide in time, and goes to
 *        the treasury when the challenged result is upheld (as in version 4).
 *      - finalizeMarket settles a market on Verify's final result; the validator fee goes to the validators whose
 *        votes decided it. A result reached without deciding votes (split, deadline, timeout) is INVALID: stakes
 *        are returned and no settlement fee is charged.
 *      - Safety net: if Verify has no final result 30 days after a market closed, anyone can make it refundable.
 *      - The settlement fee is charged on the winners' profit (the losing side's pool), not on the whole pool.
 *      - Validators (as Verify lists them) still cannot stake, and Verify refuses a vote from a validator holding a
 *        position in the market (hasPosition).
 */
contract AssetOracleMarketManagerV7 is Ownable2Step, ReentrancyGuard, IVerifyRequester {
    using SafeERC20 for IERC20;

    bytes32 public constant MARKET_CREATOR_ROLE = keccak256("MARKET_CREATOR_ROLE");
    bytes32 public constant AUTOMATED_MARKET_CREATOR_ROLE = keccak256("AUTOMATED_MARKET_CREATOR_ROLE");

    uint256 internal constant BPS = 10_000;
    // Version 7: the fixed limits below are internal (no getter) to keep the contract under the 24 KB size limit with
    // the external review's fixes; their values are here and in docs/NEXT-CONTRACT-AUDIT-PACK.md.
    uint256 internal constant MAX_SETTLEMENT_FEE_BPS = 1_000; // hard cap: 10%
    uint256 internal constant VALIDATOR_SHARE_OF_SETTLEMENT_FEE_BPS = 1_500; // 15% of settlement fee; treasury receives the remaining 85%
    uint256 public constant CREATOR_SHARE_OF_TRADING_FEE_BPS = 2_000; // 20% of a market's trading fee to its creator
    /// @notice Rewards update (21 Dec 2026): 40% of each released trading fee goes to the rewards pot, which pays
    ///         ambassadors and affiliates weekly for their referrals and returns what nobody earned to the treasury.
    uint256 internal constant REWARDS_POT_SHARE_OF_TRADING_FEE_BPS = 4_000;
    /// @notice Upper bound for the minimum stake and the dispute deposit, in whole tokens.
    uint256 internal constant MAX_STAKE_OR_BOND_WHOLE_TOKENS = 1_000;
    /// @notice If Verify has no final result this long after a market closed, anyone can make it refundable.
    uint64 internal constant RESOLUTION_SAFETY_TIMEOUT = 30 days;
    /// @notice Largest batch for closeMarkets / finalizeMarkets.
    uint256 internal constant MAX_BATCH = 50;
    /// @notice The most picks one stakeMany call may take.
    uint256 internal constant MAX_PICKS = 10;
    /// @notice Version 7 (audit D9): the dispute deposit is at least this share of the market's pool...
    uint256 internal constant DISPUTE_BOND_POOL_BPS = 100; // 1%
    /// @notice ...capped at this many whole tokens.
    uint256 internal constant DISPUTE_BOND_CAP_WHOLE_TOKENS = 10_000;
    uint256 public constant tradingFeeBps = 200; // immutable 2%, charged in addition to stake
    uint256 public settlementFeeBps = 500; // 5% of the losing side; the owner may change it up to 10% for new markets
    enum Stablecoin { USDC, USDT, CNGN }
    enum MarketType { MANUAL, AUTOMATED }
    enum Outcome { UNRESOLVED, YES, NO, INVALID }
    /// @dev Same values as version 4 so tools read both alike. Version 5 never uses DISPUTED or ARBITRATION: a
    ///      market stays CLOSED while Verify decides (read verify.getQuestion for the detail), then SETTLED.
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
    mapping(uint256 => uint256) internal claimedPayoutsByMarket;

    /// @notice Settings applied to markets created from now on (atomic token units; 0 = none).
    mapping(Stablecoin => uint256) public minimumStake;
    mapping(Stablecoin => uint256) public disputeBond;
    /// @notice The values each market was created with; later setting changes never affect it.
    mapping(uint256 => uint256) public marketMinimumStake;
    mapping(uint256 => uint256) public marketDisputeBond;
    /// @notice The open dispute's deposit, who paid it, and which result it challenged.
    mapping(uint256 => address) public disputantByMarket;
    mapping(uint256 => uint256) internal heldDisputeBondByMarket;
    mapping(uint256 => Outcome) public challengedOutcomeByMarket;
    /// @notice Amounts an account can withdraw, per token (fees, deposits returned or forfeited).
    mapping(address => mapping(address => uint256)) public withdrawable;

    uint256 public marketCount;
    bool internal marketCreationStarted;

    address public treasury;
    address public validatorRewardPool;

    /// @notice Asset Oracle Verify, which decides every result. Fixed at deployment.
    AssetOracleVerify public immutable verify;
    /// @notice The rewards pot (AssetOracleRewardsPot) credited with its share of each released trading fee. Fixed at
    ///         deployment and announced by RewardsPotSet in the deployment transaction; anyone may call
    ///         withdrawFor(rewardsPot, token) to move its credit into it. Internal (no getter) to stay under 24 KB.
    address internal immutable rewardsPot;
    event RewardsPotSet(address indexed rewardsPot);
    /// @notice Each market's question on Verify (0 until the market closes with both sides).
    mapping(uint256 => uint256) public verifyQuestionId;
    /// @notice The validator wallets whose votes decided each market's result (copied from Verify).
    mapping(uint256 => address[]) private decidingValidators;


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

    /// @notice Version 6: roles without OpenZeppelin AccessControl (which no longer fits under the 24 KB limit). The
    ///         owner grants and revokes them through setMarketCreator and setAutomatedMarketCreator; hasRole and the
    ///         RoleGranted / RoleRevoked events read the same as AccessControl's.
    mapping(bytes32 => mapping(address => bool)) private _roles;
    event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender);
    event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender);

    function hasRole(bytes32 role, address account) public view returns (bool) {
        return _roles[role][account];
    }

    function _grantRole(bytes32 role, address account) internal {
        _roles[role][account] = true;
        emit RoleGranted(role, account, msg.sender);
    }

    function _revokeRole(bytes32 role, address account) internal {
        _roles[role][account] = false;
        emit RoleRevoked(role, account, msg.sender);
    }

    function _checkRole(bytes32 role) internal view {
        if (!_roles[role][msg.sender]) revert NotAllowed();
    }

    modifier onlyRole(bytes32 role) {
        _checkRole(role);
        _;
    }

    /// @notice Version 6: who receives the creator's 20% of each market's trading fee (zero: all to the treasury).
    mapping(uint256 => address) public feeCreatorByMarket;
    /// @notice Version 6: holder => operator => allowed to move the holder's positions (the position exchange).
    mapping(address => mapping(address => bool)) public positionOperator;

    /// @notice Version 7: the Agent Allowance contract, the only caller of stakeFor. Set once.
    address public agentGateway;
    /// @notice Version 7 (audit D9): what each wallet staked itself in each market and still holds (transfers in do not
    ///         count; transfers out are taken off it first, external review AOA-01).
    mapping(uint256 => mapping(address => uint256)) public ownStake;
    event AgentGatewaySet(address indexed gateway);

    event ResolutionRequested(uint256 indexed marketId, uint256 indexed questionId);

    event StablecoinConfigured(Stablecoin indexed kind, address indexed token, uint8 decimals);
    event SettlementFeeUpdated(uint256 oldFeeBps, uint256 newFeeBps);
    event MarketCreatorUpdated(address indexed account, bool enabled);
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
    event BatchItemSkipped(uint256 indexed marketId);
    /// @notice The market closed without stakes on both sides (or below the per-side minimum),
    ///         so it is refundable in full and needs no result.
    event MarketVoided(uint256 indexed marketId, uint256 totalYes, uint256 totalNo);
    event MinimumPerSideUpdated(Stablecoin indexed kind, uint256 amount);
    event TradingFeesReleased(uint256 indexed marketId, uint256 amount);
    event FeeCreatorSet(uint256 indexed marketId, address indexed creator);
    event CreatorFeePaid(uint256 indexed marketId, address indexed creator, uint256 amount);
    event PositionOperatorSet(address indexed holder, address indexed operator, bool approved);
    event PositionTransferred(uint256 indexed marketId, address indexed from, address indexed to, bool yesSide, uint256 amount);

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
    error VerifyNotReady();
    error ResultNotFinal();
    error FeeOutOfRange();
    error ValidatorCannotStake();
    error StakeBelowMinimum();
    error AmountOutOfRange();
    error OnlySelf();
    error OwnershipCannotBeRenounced();
    error Paused();
    error NotAllowed();

    constructor(address initialOwner, address treasury_, address validatorRewardPool_, address verify_, address rewardsPot_)
        Ownable(initialOwner)
    {
        if (
            initialOwner == address(0) || treasury_ == address(0) || validatorRewardPool_ == address(0) || verify_.code.length == 0
                || rewardsPot_.code.length == 0
        ) {
            revert InvalidAddress();
        }
        verify = AssetOracleVerify(verify_);
        rewardsPot = rewardsPot_;
        emit RewardsPotSet(rewardsPot_);
        treasury = treasury_;
        validatorRewardPool = validatorRewardPool_;
        _grantRole(MARKET_CREATOR_ROLE, initialOwner);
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

            // Ownership carries the initial owner-operated creator/resolver duties.
            // Explicitly revoke these privileges from the former owner to avoid stale authority.
            _grantRole(MARKET_CREATOR_ROLE, newOwner);
            _grantRole(AUTOMATED_MARKET_CREATOR_ROLE, newOwner);
            _revokeRole(MARKET_CREATOR_ROLE, previousOwner);
            _revokeRole(AUTOMATED_MARKET_CREATOR_ROLE, previousOwner);
        }
    }

    /// @notice True for Asset Oracle Verify's validators (kept for tools that read it from the market contract).
    function isValidator(address account) public view returns (bool) {
        return verify.isValidator(account);
    }

    /// @notice True once Verify has its validators and accepts questions from this contract.
    function validatorRosterConfigured() public view returns (bool) {
        return verify.validatorRosterConfigured() && verify.isRequester(address(this));
    }

    /// @inheritdoc IVerifyRequester
    function hasPosition(uint256 marketId, address account) external view returns (bool) {
        Position storage position = positions[marketId][account];
        return position.yes != 0 || position.no != 0;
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

    /// @notice Create a manually proposed market. Its result comes from Asset Oracle Verify.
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
    ///         Its result comes from Asset Oracle Verify, like a manual market's.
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
        if (!validatorRosterConfigured()) revert VerifyNotReady();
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
        _stake(msg.sender, marketId, yesSide, stakeAmount);
    }

    /// @notice Version 7: a stake in `account`'s name, paid by the caller. Only the Agent Allowance contract may call
    ///         it, after checking the allowance `account` signed; the position, any payout and any refund belong to
    ///         `account`.
    function stakeFor(address account, uint256 marketId, bool yesSide, uint256 stakeAmount) external nonReentrant {
        if (msg.sender != agentGateway) revert NotAllowed();
        _stake(account, marketId, yesSide, stakeAmount);
    }

    /// @notice Version 7: name the Agent Allowance contract. Once only, so the owner can never swap in another.
    function setAgentGateway(address gateway) external onlyOwner {
        if (agentGateway != address(0) || gateway.code.length == 0) revert InvalidAddress();
        agentGateway = gateway;
        emit AgentGatewaySet(gateway);
    }

    /// @notice Several picks in one transaction (for example every row of a match card): each pick is an ordinary stake
    /// on its own market, paid and settled on its own. All or nothing: if any pick is refused, none is taken.
    /// @dev Caller approves the sum of every stake plus its trading fee once.
    function stakeMany(uint256[] calldata marketIds, bool[] calldata yesSides, uint256[] calldata stakeAmounts) external nonReentrant {
        uint256 count = marketIds.length;
        if (count == 0 || count > MAX_PICKS || yesSides.length != count || stakeAmounts.length != count) revert InvalidMarketParameters();
        for (uint256 i = 0; i < count; i++) {
            _stake(msg.sender, marketIds[i], yesSides[i], stakeAmounts[i]);
        }
    }

    /// @dev The caller pays; `account` owns the position (they are the same except through stakeFor).
    function _stake(address account, uint256 marketId, bool yesSide, uint256 stakeAmount) internal {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (paused) revert Paused();
        if (market.status != Status.OPEN || block.timestamp >= market.closeTime) revert MarketNotOpen();
        if (stakeAmount == 0) revert InvalidMarketParameters();
        // Validators decide outcomes, so they may not hold positions.
        if (account == address(0)) revert InvalidAddress();
        if (isValidator(account)) revert ValidatorCannotStake();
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

        Position storage position = positions[marketId][account];
        if (!participantRegistered[marketId][account]) {
            participantRegistered[marketId][account] = true;
            participantCountByMarket[marketId]++;
            participantsByMarket[marketId].push(account);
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
        tradingFeePaid[marketId][account] += tradingFee;
        ownStake[marketId][account] += stakeAmount;
        heldTradingFeeByMarket[marketId] += tradingFee;
        emit Staked(marketId, account, yesSide, stakeAmount, tradingFee, stakeAmount);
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

    function closeMarket(uint256 marketId) external nonReentrant {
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
        // Both sides staked: ask Asset Oracle Verify for the result. Its validators vote there.
        uint256 questionId = verify.requestResolution(marketId, market.challengePeriod);
        verifyQuestionId[marketId] = questionId;
        emit ResolutionRequested(marketId, questionId);
    }

    /// @dev The market closed with both sides: its held trading fees go 20% to the creator (if any), 40% to the rewards
    ///      pot and the rest to the treasury.
    function _releaseTradingFees(uint256 marketId, Market storage market) internal {
        if (tradingFeeReleased[marketId]) return;
        tradingFeeReleased[marketId] = true;
        uint256 amount = heldTradingFeeByMarket[marketId];
        heldTradingFeeByMarket[marketId] = 0;
        IERC20 token = IERC20(stablecoins[market.stablecoin].token);
        address creator = feeCreatorByMarket[marketId];
        uint256 creatorPart = creator == address(0) ? 0 : (amount * CREATOR_SHARE_OF_TRADING_FEE_BPS) / BPS;
        if (creatorPart > 0) {
            _credit(creator, token, creatorPart);
            emit CreatorFeePaid(marketId, creator, creatorPart);
        }
        uint256 potPart = (amount * REWARDS_POT_SHARE_OF_TRADING_FEE_BPS) / BPS;
        _credit(rewardsPot, token, potPart);
        _credit(treasury, token, amount - creatorPart - potPart);
        emit TradingFeesReleased(marketId, amount);
    }

    /// @notice Version 6: name who receives the creator's share of a market's trading fee. Once, before anyone stakes,
    ///         by the wallet that created that market (or the owner). The creator cannot be a validator.
    function setFeeCreator(uint256 marketId, address creator) external onlyRole(MARKET_CREATOR_ROLE) {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        // Version 7 (external review AOA-02): another creator wallet cannot name the fee recipient of a market it
        // did not create.
        if (msg.sender != market.creator && msg.sender != owner()) revert NotAllowed();
        if (creator == address(0) || isValidator(creator)) revert InvalidAddress();
        if (market.totalStaked != 0 || feeCreatorByMarket[marketId] != address(0)) revert InvalidStatus();
        feeCreatorByMarket[marketId] = creator;
        emit FeeCreatorSet(marketId, creator);
    }

    /// @notice Version 6: allow (or stop) an operator, such as the position exchange, to move your positions.
    function setPositionOperator(address operator, bool approved) external {
        positionOperator[msg.sender][operator] = approved;
        emit PositionOperatorSet(msg.sender, operator, approved);
    }

    /// @notice Version 6: move part or all of a position to another wallet while the market is open (before close
    ///         time). The holder, or an operator the holder approved, calls it. The trading fee stays with the wallet
    ///         that paid it (refunded to it if the market is cancelled); the stake moves with the position.
    function transferPosition(address from, uint256 marketId, bool yesSide, uint256 amount, address to) external {
        if (msg.sender != from && !positionOperator[from][msg.sender]) revert NotAllowed();
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (paused) revert Paused();
        if (market.status != Status.OPEN || block.timestamp >= market.closeTime) revert MarketNotOpen();
        if (to == address(0) || to == from || to == address(this)) revert InvalidAddress();
        // Version 7 (audit S1): also refuse a wallet announced to take a validator seat.
        if (verify.isValidatorOrPending(to)) revert ValidatorCannotStake();
        Position storage source = positions[marketId][from];
        uint256 held = yesSide ? source.yes : source.no;
        if (amount == 0 || amount > held) revert AmountOutOfRange();
        if (!participantRegistered[marketId][to]) {
            // Version 7 (audit S2): a new wallet gets at least the market's minimum, and the sender keeps at least
            // that much unless the whole side moves, so tiny transfers can't grow the payout list.
            uint256 minimum = marketMinimumStake[marketId];
            if (amount < minimum || (amount != held && held - amount < minimum)) revert StakeBelowMinimum();
            participantRegistered[marketId][to] = true;
            participantCountByMarket[marketId]++;
            participantsByMarket[marketId].push(to);
        }
        Position storage target = positions[marketId][to];
        if (yesSide) {
            source.yes -= amount;
            target.yes += amount;
        } else {
            source.no -= amount;
            target.no += amount;
        }
        // Version 7 (external review AOA-01): what moves out comes off the sender's own stake first, so a wallet
        // that sold its stake no longer counts as having a stake of its own when it comes to disputes.
        uint256 own = ownStake[marketId][from];
        ownStake[marketId][from] = amount >= own ? 0 : own - amount;
        emit PositionTransferred(marketId, from, to, yesSide, amount);
    }

    /// @notice Dispute the result Verify proposed for a market: once, by a participant, before the challenge window
    ///         ends. The deposit is taken here and the dispute is forwarded to Verify, whose validators vote again.
    function disputeResolution(uint256 marketId, bytes32 evidenceHash) external nonReentrant {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.CLOSED) revert InvalidStatus();
        if (disputeFiledByMarket[marketId]) revert AlreadyDisputed();
        // Version 7 (audit D9): a stake of your own, at least the market's minimum, not only a position moved in.
        uint256 own = ownStake[marketId][msg.sender];
        if (own == 0 || own < marketMinimumStake[marketId]) revert DisputeRequiresParticipant();
        if (evidenceHash == bytes32(0)) revert InvalidMarketParameters();
        uint256 questionId = verifyQuestionId[marketId];
        AssetOracleVerify.Question memory question = verify.getQuestion(questionId);
        if (question.status != AssetOracleVerify.Status.PROPOSED) revert InvalidStatus();
        if (block.timestamp >= uint256(question.proposedAt) + question.challengePeriod) revert ChallengeWindowClosed();
        disputeFiledByMarket[marketId] = true;
        uint256 bond = disputeBondFor(marketId);
        if (bond > 0) {
            IERC20 token = IERC20(stablecoins[market.stablecoin].token);
            uint256 beforeBalance = token.balanceOf(address(this));
            token.safeTransferFrom(msg.sender, address(this), bond);
            if (token.balanceOf(address(this)) - beforeBalance != bond) revert ExactTransferRequired();
            heldDisputeBondByMarket[marketId] = bond;
            emit DisputeBondPaid(marketId, msg.sender, bond);
        }
        disputantByMarket[marketId] = msg.sender;
        challengedOutcomeByMarket[marketId] = Outcome(uint8(question.outcome));
        verify.dispute(questionId, evidenceHash);
        emit MarketDisputed(marketId, msg.sender, evidenceHash);
    }

    /// @notice Version 7 (audit D9): the deposit to dispute this market now: the fixed deposit it was created with, or
    ///         1% of its pool if that is larger, capped at 10,000 whole tokens.
    function disputeBondFor(uint256 marketId) public view returns (uint256 bond) {
        Market storage market = markets[marketId];
        bond = marketDisputeBond[marketId];
        uint256 share = (market.totalStaked * DISPUTE_BOND_POOL_BPS) / BPS;
        uint256 cap = DISPUTE_BOND_CAP_WHOLE_TOKENS * (10 ** uint256(stablecoins[market.stablecoin].decimals));
        if (share > cap) share = cap;
        if (share > bond) bond = share;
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

    /// @notice Settle a market on Verify's final result. Anyone may call it. If Verify's result is ready to become
    ///         final (challenge window over, or a dispute timed out), it is made final on Verify first.
    function finalizeMarket(uint256 marketId) external nonReentrant {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.CLOSED) revert InvalidStatus();
        uint256 questionId = verifyQuestionId[marketId];
        if (questionId == 0) revert InvalidStatus();
        AssetOracleVerify.Question memory question = verify.getQuestion(questionId);
        if (question.status == AssetOracleVerify.Status.PROPOSED && block.timestamp >= uint256(question.proposedAt) + question.challengePeriod) {
            verify.finalize(questionId);
            question = verify.getQuestion(questionId);
        } else if (question.status == AssetOracleVerify.Status.DISPUTED && block.timestamp >= uint256(question.disputeFiledAt) + verify.DISPUTE_TIMEOUT()) {
            verify.timeoutDispute(questionId);
            question = verify.getQuestion(questionId);
        }
        if (question.status != AssetOracleVerify.Status.FINAL) revert ResultNotFinal();

        Outcome outcome = Outcome(uint8(question.outcome));
        market.outcome = outcome;
        market.evidenceHash = question.evidenceHash;
        market.resolvedAt = question.finalizedAt;
        delete decidingValidators[marketId];
        if (outcome != Outcome.INVALID) {
            address[] memory deciders = verify.getDecidingValidators(questionId);
            for (uint256 i = 0; i < deciders.length; i++) decidingValidators[marketId].push(deciders[i]);
        }
        if (disputeFiledByMarket[marketId]) {
            // Version 7 (audit D2): returned only when the result changed. A dispute that timed out keeps the
            // proposed result, so the deposit is forfeited.
            bool returnToDisputant = outcome != challengedOutcomeByMarket[marketId];
            _settleDisputeBond(marketId, market, returnToDisputant);
        }
        market.status = Status.SETTLED;
        emit MarketResolved(marketId, outcome, question.evidenceHash, address(verify));
        emit MarketFinalized(marketId, outcome);
    }

    function claim(uint256 marketId) external nonReentrant {
        _claimFor(marketId, msg.sender);
    }

    /// @notice Distribute payouts to a bounded slice of participants once the market is settled.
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
        IERC20 token = IERC20(stablecoins[market.stablecoin].token);
        if (position.yes == 0 && position.no == 0) {
            // Version 6: a participant who moved the whole position away is counted as claimed (nothing to pay), so
            // the end-of-market accounting still completes. Wallets that never took part are refused.
            if (!participantRegistered[marketId][user]) revert NothingToClaim();
            position.claimed = true;
            _recordSettlementClaim(marketId, market, token);
            return;
        }
        uint256 amount;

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

        // Both sides always have stakes once a market can be resolved (since version 4), so the
        // winning side is never empty.
        uint256 winningPool = market.outcome == Outcome.YES ? market.totalYes : market.totalNo;

        uint256 fee = _settlementFee(marketId, market);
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

    /// @dev The settlement fee for a YES or NO result is charged on the winners' profit only: the losing side's pool,
    ///      which is exactly what the winners gain. Every winner gets back the full stake plus 90% (at the default
    ///      10%) of their share of the losing pool, so a winning position always makes a profit when anyone took the
    ///      other side.
    function _settlementFee(uint256 marketId, Market storage market) internal view returns (uint256 fee) {
        uint256 losingPool = market.outcome == Outcome.YES ? market.totalNo : market.totalYes;
        fee = (losingPool * marketSettlementFeeBps[marketId]) / BPS;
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

        uint256 accounted = claimedPayoutsByMarket[marketId] + _settlementFee(marketId, market);
        if (accounted > market.totalStaked) revert InvalidMarketParameters();
        uint256 dust = market.totalStaked - accounted;
        if (dust > 0) {
            _credit(treasury, token, dust);
            emit SettlementDustSwept(marketId, dust);
        }
    }

    mapping(uint256 => bool) internal feesPaid;
    mapping(uint256 => bool) public disputeFiledByMarket;
    function cancelMarket(uint256 marketId, bytes32 reasonHash) external onlyOwner {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.OPEN) revert InvalidStatus();
        // Version 7 (audit D11): only before closing time; after it a market ends through Verify or the safety refund.
        if (block.timestamp >= market.closeTime) revert MarketNotOpen();
        market.status = Status.CANCELLED;
        market.evidenceHash = reasonHash;
        emit MarketCancelled(marketId, reasonHash);
    }

    /// @notice Safety net: if Verify has no final result 30 days after the market closed, anyone can make the market
    ///         refundable. Every participant gets their stake back and any dispute deposit is returned.
    function refundTimedOutMarket(uint256 marketId) external nonReentrant {
        Market storage market = markets[marketId];
        if (market.id == 0) revert MarketNotFound();
        if (market.status != Status.CLOSED) revert InvalidStatus();
        if (block.timestamp < uint256(market.closeTime) + RESOLUTION_SAFETY_TIMEOUT) revert ChallengeWindowActive();
        uint256 questionId = verifyQuestionId[marketId];
        if (questionId != 0) {
            // A result that is final, or ready to be made final, must be used: the safety net is only for a
            // question Verify cannot finish.
            AssetOracleVerify.Question memory question = verify.getQuestion(questionId);
            if (question.status == AssetOracleVerify.Status.FINAL) revert InvalidStatus();
            if (question.status == AssetOracleVerify.Status.PROPOSED && block.timestamp >= uint256(question.proposedAt) + question.challengePeriod) revert InvalidStatus();
            if (question.status == AssetOracleVerify.Status.DISPUTED && block.timestamp >= uint256(question.disputeFiledAt) + verify.DISPUTE_TIMEOUT()) revert InvalidStatus();
        }
        market.status = Status.REFUNDABLE;
        if (disputeFiledByMarket[marketId]) _settleDisputeBond(marketId, market, true);
        emit DisputeTimedOut(marketId);
    }

    function refundCancelled(uint256 marketId) external nonReentrant {
        _refund(marketId, msg.sender);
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
        Position storage position = positions[marketId][participant];
        if (position.claimed) revert AlreadyClaimed();
        uint256 amount = position.yes + position.no;
        // Version 6: a wallet that moved its whole position away still gets its own trading fee back.
        if (amount == 0 && (tradingFeeReleased[marketId] || tradingFeePaid[marketId][participant] == 0)) revert NothingToClaim();
        position.claimed = true;
        if (!tradingFeeReleased[marketId]) {
            uint256 fee = tradingFeePaid[marketId][participant];
            if (fee > 0) {
                tradingFeePaid[marketId][participant] = 0;
                heldTradingFeeByMarket[marketId] -= fee;
                amount += fee;
            }
        }
        if (amount > 0) IERC20(stablecoins[market.stablecoin].token).safeTransfer(participant, amount);
        emit Refunded(marketId, participant, amount);
    }

    function getMarket(uint256 marketId) external view returns (Market memory) {
        if (markets[marketId].id == 0) revert MarketNotFound();
        return markets[marketId];
    }
}
