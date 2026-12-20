// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/**
 * @title QuickRoundsV2
 * @notice Version 2 (next mainnet version, not deployed; one deployment per asset on Asset Chain, BNB Chain and Base,
 *         same settings on each). Exactly version 1 plus: (1) agent allowances: `betFor`, callable only by the Agent
 *         Allowance contract set once by the owner, places a bet in the person's own name, paid by that contract from
 *         the person's wallet within the limits they signed; `claimFor` lets anyone collect a wallet's finished rounds,
 *         always paid to that wallet; (2) audit fix D7: a new price is also checked against the last price recorded at
 *         any earlier boundary, not only the boundary just before, so a gap can no longer skip the check.
 *
 *         Version 1 notes: Asset Oracle Quick Rounds: 5-minute "will Bitcoin go up or down?" rounds. Separate from Markets and Verify.
 *
 *         Times are 5-minute boundaries (multiples of 300 seconds). A round is named by its lock time T:
 *         - Betting: from T - 5 min until T. Anyone stakes UP or DOWN (one side per wallet per round).
 *         - Live:    from T until T + 5 min. No betting.
 *         - Result:  the bot records the BTC/USD price at every boundary, so price(T) is the round's start price
 *                    and price(T + 5 min) its end price (which is also the next round's start price).
 *                    End above start: UP wins. Below: DOWN wins. Equal: everyone is refunded.
 *
 *         Winners get their stake back plus their share of the losing side's pool, less the fee on that profit
 *         (10% by default, fixed for a round when its first bet arrives). A round is refunded in full, with no fee,
 *         when only one side was staked, the start and end prices come from different sources, the prices are
 *         equal, or a price was not recorded within 30 minutes of its time.
 *
 *         Safety limits on the bot: a price more than 5% away from the boundary just before it is refused (Bitcoin
 *         almost never moves that much in 5 minutes, so it is treated as a bad reading), and a new operator can only
 *         take over 48 hours after the owner announces it, so a fake price recorder cannot be swapped in quietly.
 *
 * @dev The operator (bot) only records prices; it can never move funds and cannot bet. A price can only be recorded
 *      for a past boundary and only within 30 minutes of it; once that window has passed the round is refundable,
 *      so a late price can never race a refund. Claims and refunds are never paused.
 */
contract QuickRoundsV2 is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint64 public constant ROUND_SECONDS = 300;
    /// @notice A price must be recorded within this time of its boundary; after it, rounds needing it are refunded.
    uint64 public constant PRICE_DEADLINE = 30 minutes;
    uint256 internal constant BPS = 10_000;
    uint256 public constant MAX_FEE_BPS = 1_000; // 10% of the winners' profit
    uint256 internal constant MAX_STAKE_WHOLE_TOKENS = 1_000;
    uint256 internal constant MAX_BATCH = 50;
    /// @notice Largest accepted move between two neighbouring boundaries: 5% (in basis points).
    uint256 public constant MAX_MOVE_BPS = 500;
    /// @notice Time between announcing a new operator and it taking over.
    uint64 public constant OPERATOR_CHANGE_DELAY = 48 hours;
    /// @notice Version 2 (audit D7): each extra 5-minute gap since the last recorded price allows 1% more move...
    uint256 public constant EXTRA_MOVE_PER_GAP_BPS = 100;
    /// @notice ...up to 15% in all.
    uint256 public constant MAX_GAP_MOVE_BPS = 1_500;
    /// @notice After this long with no price (an outage), the next price starts afresh without the gap check.
    uint64 public constant RESTART_GAP = 1 hours;

    /// @notice Price sources (recorded with each price so a round never mixes two exchanges).
    uint8 public constant SOURCE_COINBASE = 1;
    uint8 public constant SOURCE_BINANCE = 2;
    /// @notice Mainnet (security review, 7 Dec 2026): the middle price of Coinbase, Binance and Kraken, so one exchange
    ///         cannot decide a round alone.
    uint8 public constant SOURCE_MEDIAN = 3;

    enum State { NONE, BETTING, LIVE, AWAITING_PRICE, UP, DOWN, REFUND }

    struct Round {
        uint128 upPool;
        uint128 downPool;
        uint16 feeBps;
        bool feeSet;
    }

    struct Position {
        uint128 amount;
        bool up;
        bool claimed;
    }

    struct PricePoint {
        uint128 price; // USD with 8 decimals
        uint8 source;
        uint64 recordedAt;
    }

    IERC20 public immutable token;
    uint8 public immutable tokenDecimals;

    address public operator;
    address public pendingOperator;
    uint64 public pendingOperatorEffectiveAt;
    address public treasury;
    uint256 public feeBps = 1_000;
    uint256 public minStake;
    uint256 public maxStake;
    bool public paused;
    uint256 public feesOwed;

    mapping(uint64 => Round) internal _rounds;
    mapping(uint64 => mapping(address => Position)) internal _positions;
    mapping(uint64 => PricePoint) internal _prices;

    /// @notice Version 2: the Agent Allowance contract, the only caller of betFor. Set once.
    address public agentGateway;
    /// @notice Version 2 (audit D7): the latest boundary that has a price, and that price.
    uint64 public lastRecordedTime;
    uint128 public lastRecordedPrice;

    event Bet(uint64 indexed round, address indexed account, bool up, uint256 amount);
    event PriceRecorded(uint64 indexed time, uint256 price, uint8 source);
    event Claimed(uint64 indexed round, address indexed account, uint256 payout, uint256 fee, bool refund);
    event FeesWithdrawn(address indexed treasury, uint256 amount);
    event OperatorSet(address operator);
    event OperatorChangeAnnounced(address indexed current, address indexed next, uint64 effectiveAt);
    event OperatorChangeCancelled(address indexed next);
    event TreasurySet(address treasury);
    event FeeSet(uint256 feeBps);
    event StakeLimitsSet(uint256 minStake, uint256 maxStake);
    event PausedSet(bool paused);
    event AgentGatewaySet(address indexed gateway);

    error InvalidAddress();
    error InvalidRound();
    error BettingClosed();
    error BetsPaused();
    error AmountOutOfRange();
    error OtherSide();
    error OperatorCannotBet();
    error NotOperator();
    error InvalidPrice();
    error PriceAlreadyRecorded();
    error OutsidePriceWindow();
    error NotSettled();
    error NothingToClaim();
    error InvalidFee();
    error BatchTooLarge();
    error PriceJumpTooLarge();
    error NoPendingOperator();
    error OperatorChangeNotReady();
    error NotAllowed();

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    constructor(address owner_, address token_, address operator_, address treasury_) Ownable(owner_) {
        if (token_ == address(0) || operator_ == address(0) || treasury_ == address(0) || owner_ == address(0)) {
            revert InvalidAddress();
        }
        token = IERC20(token_);
        tokenDecimals = IERC20Metadata(token_).decimals();
        operator = operator_;
        treasury = treasury_;
        uint256 unit = 10 ** uint256(tokenDecimals);
        minStake = 1 * unit;
        maxStake = 100 * unit;
    }

    // ---------------------------------------------------------------- betting

    /// @notice Stake on round `round` (its lock time). Adding to a position is allowed on the same side only.
    function bet(uint64 round, bool up, uint256 amount) external nonReentrant {
        _bet(msg.sender, round, up, amount);
    }

    /// @notice Version 2: a bet in `account`'s name, paid by the caller. Only the Agent Allowance contract may call it,
    ///         after checking the allowance `account` signed. The position and its payout belong to `account`.
    function betFor(address account, uint64 round, bool up, uint256 amount) external nonReentrant {
        if (msg.sender != agentGateway) revert NotAllowed();
        _bet(account, round, up, amount);
    }

    /// @dev The caller pays; `account` owns the position (the same wallet except through betFor).
    function _bet(address account, uint64 round, bool up, uint256 amount) internal {
        if (paused) revert BetsPaused();
        if (round % ROUND_SECONDS != 0) revert InvalidRound();
        if (block.timestamp >= round || block.timestamp + ROUND_SECONDS < round) revert BettingClosed();
        if (account == address(0)) revert InvalidAddress();
        if (account == operator || msg.sender == operator) revert OperatorCannotBet();
        Position storage position = _positions[round][account];
        if (position.amount > 0 && position.up != up) revert OtherSide();
        uint256 total = uint256(position.amount) + amount;
        if (amount == 0 || total < minStake || total > maxStake) revert AmountOutOfRange();

        Round storage r = _rounds[round];
        if (!r.feeSet) {
            r.feeBps = uint16(feeBps);
            r.feeSet = true;
        }
        position.amount = uint128(total);
        position.up = up;
        if (up) r.upPool += uint128(amount);
        else r.downPool += uint128(amount);

        token.safeTransferFrom(msg.sender, address(this), amount);
        emit Bet(round, account, up, amount);
    }

    // ---------------------------------------------------------------- prices (bot)

    /// @notice Records the BTC/USD price (8 decimals) at boundary `time`, from `source`.
    function recordPrice(uint64 time, uint256 price, uint8 source) public onlyOperator {
        if (time % ROUND_SECONDS != 0) revert InvalidRound();
        if (block.timestamp < time || block.timestamp >= uint256(time) + PRICE_DEADLINE) revert OutsidePriceWindow();
        if (price == 0 || price > type(uint128).max) revert InvalidPrice();
        if (source != SOURCE_COINBASE && source != SOURCE_BINANCE && source != SOURCE_MEDIAN) revert InvalidPrice();
        if (_prices[time].price != 0) revert PriceAlreadyRecorded();
        uint256 previous = _prices[time - ROUND_SECONDS].price;
        if (previous != 0) {
            uint256 diff = price > previous ? price - previous : previous - price;
            if (diff * BPS > previous * MAX_MOVE_BPS) revert PriceJumpTooLarge();
        }
        // Version 2 (audit D7): also compare with the last recorded price, wherever it is, allowing 5% plus 1% per
        // extra 5-minute gap, at most 15%. After an outage longer than RESTART_GAP the price starts afresh.
        uint64 lastTime = lastRecordedTime;
        if (lastTime != 0) {
            uint256 gap = time > lastTime ? time - lastTime : lastTime - time;
            if (gap != 0 && gap <= RESTART_GAP) {
                uint256 allowed = MAX_MOVE_BPS + EXTRA_MOVE_PER_GAP_BPS * (gap / ROUND_SECONDS - 1);
                if (allowed > MAX_GAP_MOVE_BPS) allowed = MAX_GAP_MOVE_BPS;
                uint256 last = lastRecordedPrice;
                uint256 moved = price > last ? price - last : last - price;
                if (moved * BPS > last * allowed) revert PriceJumpTooLarge();
            }
        }
        if (time > lastTime) {
            lastRecordedTime = time;
            lastRecordedPrice = uint128(price);
        }
        _prices[time] = PricePoint(uint128(price), source, uint64(block.timestamp));
        emit PriceRecorded(time, price, source);
    }

    /// @notice Records several boundaries at once (catch-up after a restart).
    function recordPrices(uint64[] calldata times, uint256[] calldata prices, uint8[] calldata sources) external onlyOperator {
        if (times.length != prices.length || times.length != sources.length) revert InvalidPrice();
        if (times.length > MAX_BATCH) revert BatchTooLarge();
        for (uint256 i = 0; i < times.length; i++) recordPrice(times[i], prices[i], sources[i]);
    }

    // ---------------------------------------------------------------- results and claims

    /// @notice Where round `round` stands now.
    function stateOf(uint64 round) public view returns (State) {
        if (round % ROUND_SECONDS != 0) return State.NONE;
        if (block.timestamp < round) {
            return block.timestamp + ROUND_SECONDS >= round ? State.BETTING : State.NONE;
        }
        Round storage r = _rounds[round];
        // Betting is over: a round with one side (or none) has nobody to win from.
        if (r.upPool == 0 || r.downPool == 0) return State.REFUND;
        PricePoint storage start = _prices[round];
        uint64 end = round + ROUND_SECONDS;
        if (start.price == 0) {
            return block.timestamp >= uint256(round) + PRICE_DEADLINE ? State.REFUND
                : block.timestamp < end ? State.LIVE : State.AWAITING_PRICE;
        }
        if (block.timestamp < end) return State.LIVE;
        PricePoint storage finish = _prices[end];
        if (finish.price == 0) {
            return block.timestamp >= uint256(end) + PRICE_DEADLINE ? State.REFUND : State.AWAITING_PRICE;
        }
        if (start.source != finish.source || start.price == finish.price) return State.REFUND;
        return finish.price > start.price ? State.UP : State.DOWN;
    }

    /// @notice What `account` would receive for `round` now (0 if nothing, or not settled yet).
    function claimableOf(uint64 round, address account) public view returns (uint256 payout, uint256 fee, bool refund) {
        Position storage position = _positions[round][account];
        if (position.amount == 0 || position.claimed) return (0, 0, false);
        State state = stateOf(round);
        if (state == State.REFUND) return (position.amount, 0, true);
        if (state != State.UP && state != State.DOWN) return (0, 0, false);
        bool upWon = state == State.UP;
        if (position.up != upWon) return (0, 0, false);
        Round storage r = _rounds[round];
        uint256 winning = upWon ? r.upPool : r.downPool;
        uint256 losing = upWon ? r.downPool : r.upPool;
        uint256 profit = (uint256(position.amount) * losing) / winning;
        fee = (profit * r.feeBps) / BPS;
        payout = uint256(position.amount) + profit - fee;
    }

    /// @notice Claims winnings or refunds for several rounds at once.
    function claim(uint64[] calldata rounds) external nonReentrant {
        _claim(msg.sender, rounds);
    }

    /// @notice Version 2: collect `account`'s finished rounds. Anyone may call it (for example an agent or the bot);
    ///         the money always goes to `account`.
    function claimFor(address account, uint64[] calldata rounds) external nonReentrant {
        if (account == address(0)) revert InvalidAddress();
        _claim(account, rounds);
    }

    function _claim(address account, uint64[] calldata rounds) internal {
        if (rounds.length > MAX_BATCH) revert BatchTooLarge();
        uint256 total;
        for (uint256 i = 0; i < rounds.length; i++) {
            uint64 round = rounds[i];
            (uint256 payout, uint256 fee, bool refund) = claimableOf(round, account);
            if (payout == 0) {
                State state = stateOf(round);
                if (state != State.UP && state != State.DOWN && state != State.REFUND) revert NotSettled();
                revert NothingToClaim();
            }
            _positions[round][account].claimed = true;
            feesOwed += fee;
            total += payout;
            emit Claimed(round, account, payout, fee, refund);
        }
        if (total == 0) revert NothingToClaim();
        token.safeTransfer(account, total);
    }

    /// @notice Sends collected fees to the treasury. Anyone may call.
    function withdrawFees() external nonReentrant {
        uint256 amount = feesOwed;
        if (amount == 0) revert NothingToClaim();
        feesOwed = 0;
        token.safeTransfer(treasury, amount);
        emit FeesWithdrawn(treasury, amount);
    }

    // ---------------------------------------------------------------- views

    function getRound(uint64 round) external view returns (
        uint256 upPool, uint256 downPool, uint256 roundFeeBps,
        uint256 startPrice, uint8 startSource, uint256 endPrice, uint8 endSource, State state
    ) {
        Round storage r = _rounds[round];
        PricePoint storage start = _prices[round];
        PricePoint storage finish = _prices[round + ROUND_SECONDS];
        return (r.upPool, r.downPool, r.feeSet ? r.feeBps : feeBps, start.price, start.source, finish.price, finish.source,
            stateOf(round));
    }

    function positionOf(uint64 round, address account) external view returns (uint256 amount, bool up, bool claimed) {
        Position storage position = _positions[round][account];
        return (position.amount, position.up, position.claimed);
    }

    function priceAt(uint64 time) external view returns (uint256 price, uint8 source, uint64 recordedAt) {
        PricePoint storage point = _prices[time];
        return (point.price, point.source, point.recordedAt);
    }

    /// @notice The round currently taking bets (its lock time).
    function currentBettingRound() external view returns (uint64) {
        return uint64((block.timestamp / ROUND_SECONDS + 1) * ROUND_SECONDS);
    }

    // ---------------------------------------------------------------- owner

    /// @notice Announces a new price recorder. It takes over only after OPERATOR_CHANGE_DELAY (48 hours), so
    ///         everyone can see the change coming. A new announcement replaces the pending one and restarts the delay.
    function announceOperator(address operator_) external onlyOwner {
        if (operator_ == address(0) || operator_ == operator) revert InvalidAddress();
        uint64 effectiveAt = uint64(block.timestamp) + OPERATOR_CHANGE_DELAY;
        pendingOperator = operator_;
        pendingOperatorEffectiveAt = effectiveAt;
        emit OperatorChangeAnnounced(operator, operator_, effectiveAt);
    }

    function cancelOperatorChange() external onlyOwner {
        address next = pendingOperator;
        if (next == address(0)) revert NoPendingOperator();
        delete pendingOperator;
        delete pendingOperatorEffectiveAt;
        emit OperatorChangeCancelled(next);
    }

    /// @notice Applies an announced operator once its delay has passed. Anyone may call it.
    function applyOperatorChange() external {
        address next = pendingOperator;
        if (next == address(0)) revert NoPendingOperator();
        if (block.timestamp < pendingOperatorEffectiveAt) revert OperatorChangeNotReady();
        operator = next;
        delete pendingOperator;
        delete pendingOperatorEffectiveAt;
        emit OperatorSet(next);
    }

    /// @notice Version 2: name the Agent Allowance contract. Once only, so the owner can never swap in another.
    function setAgentGateway(address gateway) external onlyOwner {
        if (agentGateway != address(0) || gateway.code.length == 0) revert InvalidAddress();
        agentGateway = gateway;
        emit AgentGatewaySet(gateway);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert InvalidAddress();
        treasury = treasury_;
        emit TreasurySet(treasury_);
    }

    /// @notice Applies to rounds whose first bet comes after this call; earlier rounds keep their fee.
    function setFeeBps(uint256 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert InvalidFee();
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
    }

    function setStakeLimits(uint256 minWholeTokens, uint256 maxWholeTokens) external onlyOwner {
        if (minWholeTokens == 0 || minWholeTokens > maxWholeTokens || maxWholeTokens > MAX_STAKE_WHOLE_TOKENS) {
            revert AmountOutOfRange();
        }
        uint256 unit = 10 ** uint256(tokenDecimals);
        minStake = minWholeTokens * unit;
        maxStake = maxWholeTokens * unit;
        emit StakeLimitsSet(minStake, maxStake);
    }

    /// @notice Pauses new bets only. Prices, claims, refunds and fee withdrawals keep working.
    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }
}
