// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {AssetOracleMarketManagerV7 as AssetOracleMarketManagerV6} from "./AssetOracleMarketManagerV7.sol";

/**
 * @title AssetOracleParlayV2
 * @notice Version 2 (next mainnet version, not deployed): version 1 for Markets V7, plus agent allowances. The Agent
 *         Allowance contract, set once by the owner, can start a parlay in a person's own name, paid from that
 *         person's wallet within the limits they signed; the parlay and its payout belong to that person. Anyone can
 *         send a finished parlay's money to its owner with withdrawFor. Version 2 has an owner only to set the Agent
 *         Allowance contract once; the owner has no other power here.
 *
 *         Version 1 notes: rolling parlays on Asset Oracle Markets V6 (owner's approval, 7 Dec 2026). A parlay is 2 to 5 picks on
 *         markets that close one after another. The stake goes into pick 1; when pick 1 wins, its whole payout rolls
 *         into pick 2 (as an ordinary stake, with its 1% trading fee), and so on. One losing pick ends the parlay.
 *         There is no house side and no reserve: every payout comes from the markets themselves, so the treasury never
 *         takes risk. If a pick is refunded (cancelled or one-sided market), the refund rolls on. If the next market
 *         has already closed when a pick settles, the parlay ends and its value is paid out.
 * @dev This contract holds the parlays' positions in the markets as one participant. What each market paid this
 *      contract is worked out from the market's own numbers (the same formula as the market contract), so it does not
 *      matter whether the market pushed the payout or this contract claimed it. Anyone (the bot) may advance a parlay.
 */
contract AssetOracleParlayV2 is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 internal constant SCALE = 1e18;
    uint256 public constant MIN_LEGS = 2;
    uint256 public constant MAX_LEGS = 5;

    struct Parlay {
        address owner;
        uint8 legCount;
        uint8 current; // index of the pick the money is in now
        bool done;
        uint256 amount; // stake in the current pick
        uint256 payout; // money waiting for the owner once done
    }

    AssetOracleMarketManagerV6 public immutable manager;
    IERC20 public immutable token;
    uint256 public parlayCount;
    mapping(uint256 => Parlay) public parlays;
    mapping(uint256 => uint256[]) internal legMarkets;
    mapping(uint256 => bool[]) internal legSides;
    /// @notice This contract's stake on each market and side (all parlays together).
    mapping(uint256 => mapping(bool => uint256)) public stakeOn;
    /// @notice Once a market is over: what one unit of stake on each side paid this contract, scaled by 1e18.
    mapping(uint256 => mapping(bool => uint256)) public payoutPerUnit;
    mapping(uint256 => bool) public marketCollected;
    /// @notice Version 2: the Agent Allowance contract, the only caller of createFor. Set once.
    address public agentGateway;

    event ParlayCreated(uint256 indexed parlayId, address indexed owner, uint256[] marketIds, bool[] sides, uint256 stake);
    event ParlayRolled(uint256 indexed parlayId, uint256 indexed marketId, uint256 stake);
    event ParlayEnded(uint256 indexed parlayId, bool won, uint256 payout);
    event ParlayPaid(uint256 indexed parlayId, address indexed owner, uint256 amount);
    event MarketCollected(uint256 indexed marketId, uint256 perUnitYes, uint256 perUnitNo);
    event AgentGatewaySet(address indexed gateway);

    error InvalidParlay();
    error NotReady();
    error NotOwner();
    error NothingToPay();
    error NotAllowed();

    constructor(address initialOwner, address manager_, address token_) Ownable(initialOwner) {
        if (manager_.code.length == 0 || token_.code.length == 0) revert InvalidParlay();
        manager = AssetOracleMarketManagerV6(manager_);
        token = IERC20(token_);
        token.forceApprove(manager_, type(uint256).max);
    }

    function renounceOwnership() public view override onlyOwner {
        revert InvalidParlay();
    }

    /// @notice Version 2: name the Agent Allowance contract. Once only, so the owner can never swap in another.
    function setAgentGateway(address gateway) external onlyOwner {
        if (agentGateway != address(0) || gateway.code.length == 0) revert InvalidParlay();
        agentGateway = gateway;
        emit AgentGatewaySet(gateway);
    }

    function legsOf(uint256 parlayId) external view returns (uint256[] memory marketIds, bool[] memory sides) {
        return (legMarkets[parlayId], legSides[parlayId]);
    }

    /// @notice Start a parlay: picks in the order their markets close (each closes after the one before). You pay the
    ///         stake plus pick 1's 1% trading fee; approve that much first.
    function create(uint256[] calldata marketIds, bool[] calldata sides, uint256 stake) external nonReentrant returns (uint256 parlayId) {
        return _create(msg.sender, marketIds, sides, stake);
    }

    /// @notice Version 2: a parlay in `account`'s name, paid by the caller (the Agent Allowance contract only).
    function createFor(address account, uint256[] calldata marketIds, bool[] calldata sides, uint256 stake) external nonReentrant returns (uint256 parlayId) {
        if (msg.sender != agentGateway) revert NotAllowed();
        return _create(account, marketIds, sides, stake);
    }

    function _create(address account, uint256[] calldata marketIds, bool[] calldata sides, uint256 stake) internal returns (uint256 parlayId) {
        uint256 count = marketIds.length;
        if (count < MIN_LEGS || count > MAX_LEGS || sides.length != count || stake == 0) revert InvalidParlay();
        if (account == address(0) || manager.isValidator(account)) revert InvalidParlay();
        uint64 previousClose;
        for (uint256 i = 0; i < count; i++) {
            AssetOracleMarketManagerV6.Market memory market = manager.getMarket(marketIds[i]);
            (address marketToken,,) = manager.stablecoins(market.stablecoin);
            if (marketToken != address(token) || market.status != AssetOracleMarketManagerV6.Status.OPEN) revert InvalidParlay();
            if (market.closeTime <= previousClose || market.closeTime <= block.timestamp) revert InvalidParlay();
            for (uint256 j = 0; j < i; j++) if (marketIds[j] == marketIds[i]) revert InvalidParlay();
            previousClose = market.closeTime;
        }
        uint256 fee = _fee(stake);
        token.safeTransferFrom(msg.sender, address(this), stake + fee);
        manager.stake(marketIds[0], sides[0], stake);
        stakeOn[marketIds[0]][sides[0]] += stake;
        parlayId = ++parlayCount;
        parlays[parlayId] = Parlay(account, uint8(count), 0, false, stake, 0);
        legMarkets[parlayId] = marketIds;
        legSides[parlayId] = sides;
        emit ParlayCreated(parlayId, account, marketIds, sides, stake);
        emit ParlayRolled(parlayId, marketIds[0], stake);
    }

    /// @notice Once a market is over, take what it owes this contract and record what each unit of stake paid.
    function collect(uint256 marketId) public nonReentrant {
        _collect(marketId);
    }

    function _collect(uint256 marketId) internal {
        if (marketCollected[marketId]) return;
        AssetOracleMarketManagerV6.Market memory market = manager.getMarket(marketId);
        uint256 yes = stakeOn[marketId][true];
        uint256 no = stakeOn[marketId][false];
        (,, bool claimed) = manager.positions(marketId, address(this));
        uint256 perYes;
        uint256 perNo;
        if (market.status == AssetOracleMarketManagerV6.Status.SETTLED) {
            if (market.outcome == AssetOracleMarketManagerV6.Outcome.INVALID) {
                perYes = SCALE;
                perNo = SCALE;
            } else {
                bool yesWon = market.outcome == AssetOracleMarketManagerV6.Outcome.YES;
                uint256 losingPool = yesWon ? market.totalNo : market.totalYes;
                uint256 winningPool = yesWon ? market.totalYes : market.totalNo;
                uint256 settlementFee = (losingPool * manager.marketSettlementFeeBps(marketId)) / BPS;
                // The market pays each winning unit (totalStaked - fee) / winningPool, rounded down per wallet.
                uint256 mine = yesWon ? yes : no;
                uint256 paid = mine == 0 ? 0 : (mine * (market.totalStaked - settlementFee)) / winningPool;
                if (yesWon) perYes = mine == 0 ? 0 : (paid * SCALE) / mine;
                else perNo = mine == 0 ? 0 : (paid * SCALE) / mine;
            }
            if (!claimed && yes + no > 0) manager.claim(marketId);
        } else if (market.status == AssetOracleMarketManagerV6.Status.REFUNDABLE || market.status == AssetOracleMarketManagerV6.Status.CANCELLED) {
            // Stakes come back; so does this contract's trading fee if it was never released. Shared by stake.
            uint256 total = yes + no;
            uint256 back = total;
            if (!manager.tradingFeeReleased(marketId)) back += manager.tradingFeePaid(marketId, address(this));
            if (total > 0) {
                perYes = (back * SCALE) / total;
                perNo = perYes;
            }
            if (!claimed && total > 0) manager.refundCancelled(marketId);
        } else {
            revert NotReady();
        }
        marketCollected[marketId] = true;
        payoutPerUnit[marketId][true] = perYes;
        payoutPerUnit[marketId][false] = perNo;
        emit MarketCollected(marketId, perYes, perNo);
    }

    /// @notice Move a parlay on once its current pick's market is over: roll the payout into the next pick, or end it.
    function advance(uint256 parlayId) external nonReentrant {
        Parlay storage parlay = parlays[parlayId];
        if (parlay.owner == address(0) || parlay.done) revert InvalidParlay();
        uint256 marketId = legMarkets[parlayId][parlay.current];
        bool side = legSides[parlayId][parlay.current];
        _collect(marketId);
        uint256 value = (parlay.amount * payoutPerUnit[marketId][side]) / SCALE;
        if (value == 0) {
            parlay.done = true;
            parlay.amount = 0;
            emit ParlayEnded(parlayId, false, 0);
            return;
        }
        uint256 next = parlay.current + 1;
        if (next == parlay.legCount) {
            _end(parlay, parlayId, value, true);
            return;
        }
        uint256 nextMarket = legMarkets[parlayId][next];
        bool nextSide = legSides[parlayId][next];
        // Stake as much as the payout covers with its 1% fee; a few units of rounding wait with the parlay's payout.
        uint256 stake = (value * BPS) / (BPS + manager.tradingFeeBps());
        while (stake > 0 && stake + _fee(stake) > value) stake--;
        try manager.stake(nextMarket, nextSide, stake) {
            stakeOn[nextMarket][nextSide] += stake;
            parlay.current = uint8(next);
            parlay.amount = stake;
            parlay.payout += value - stake - _fee(stake);
            emit ParlayRolled(parlayId, nextMarket, stake);
        } catch {
            // The next market is closed, paused or below its minimum: the parlay ends with what it has.
            _end(parlay, parlayId, value, false);
        }
    }

    function _end(Parlay storage parlay, uint256 parlayId, uint256 value, bool won) internal {
        parlay.done = true;
        parlay.amount = 0;
        parlay.payout += value;
        emit ParlayEnded(parlayId, won, parlay.payout);
    }

    /// @notice Take a finished parlay's money.
    function withdraw(uint256 parlayId) external nonReentrant {
        if (parlays[parlayId].owner != msg.sender) revert NotOwner();
        _withdraw(parlayId);
    }

    /// @notice Version 2: send a finished parlay's money to its owner. Anyone may call it; the money only goes to the
    ///         parlay's owner.
    function withdrawFor(uint256 parlayId) external nonReentrant {
        _withdraw(parlayId);
    }

    function _withdraw(uint256 parlayId) internal {
        Parlay storage parlay = parlays[parlayId];
        if (parlay.owner == address(0)) revert InvalidParlay();
        if (!parlay.done) revert NotReady();
        uint256 amount = parlay.payout;
        if (amount == 0) revert NothingToPay();
        parlay.payout = 0;
        token.safeTransfer(parlay.owner, amount);
        emit ParlayPaid(parlayId, parlay.owner, amount);
    }

    function _fee(uint256 stake) internal view returns (uint256) {
        uint256 bps = manager.tradingFeeBps();
        return (stake * bps + BPS - 1) / BPS;
    }
}
