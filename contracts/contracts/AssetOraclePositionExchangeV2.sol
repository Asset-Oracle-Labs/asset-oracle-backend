// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {AssetOracleMarketManagerV7 as AssetOracleMarketManagerV6} from "./AssetOracleMarketManagerV7.sol";

/**
 * @title AssetOraclePositionExchangeV2
 * @notice Version 2 (next mainnet version, not deployed): version 1 for Markets V7, plus agent allowances. The Agent
 *         Allowance contract, set once by the owner, can place, fill and cancel orders in a person's own name within
 *         the limits they signed: it pays from the person's wallet, positions and proceeds always belong to that
 *         person, and a sell still needs the person's own approval of this exchange on the market contract.
 *
 *         Version 1 notes: users trade open positions in Asset Oracle Markets V6 with each other (owner's approval, 7 Dec 2026):
 *         - Cash out early: sell your YES or NO position to someone's buy order before the market closes.
 *         - Limit orders: offer to sell at your price, or to buy at your price; the order waits until someone takes it.
 *         There is no house side: every trade is between two users, so the treasury never takes risk. A 1% fee on the
 *         money that changes hands (paid by the seller, at most 1%) goes to the treasury.
 * @dev Positions never sit here. A sell order stays in the seller's wallet until filled (the seller approves this
 *      contract with setPositionOperator); a buy order holds the buyer's USDT here until filled or cancelled.
 *      Prices are in token units per one whole position unit (10**decimals), so 0.62 USDT per 1 USDT of stake is
 *      620000 with 6 decimals. Orders end when the market closes.
 */
contract AssetOraclePositionExchangeV2 is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 internal constant BPS = 10_000;
    uint256 public constant MAX_FEE_BPS = 100;

    struct Order {
        address maker;
        uint256 marketId;
        bool yesSide;
        bool isSell;
        uint256 amount; // position units still open
        uint256 price; // token units per whole position unit
        uint256 deposit; // buy orders: the buyer's money still held here
    }

    AssetOracleMarketManagerV6 public immutable manager;
    IERC20 public immutable token;
    uint256 public immutable unit;
    address public treasury;
    uint256 public feeBps = 100;
    uint256 public orderCount;
    mapping(uint256 => Order) public orders;
    /// @notice Version 2: the Agent Allowance contract, the only caller of the ...For functions. Set once.
    address public agentGateway;

    event OrderPlaced(uint256 indexed orderId, uint256 indexed marketId, address indexed maker, bool yesSide, bool isSell, uint256 amount, uint256 price);
    event OrderFilled(uint256 indexed orderId, uint256 indexed marketId, address indexed taker, uint256 amount, uint256 paid, uint256 fee);
    event OrderCancelled(uint256 indexed orderId, uint256 refunded);
    event FeeSet(uint256 feeBps);
    event TreasurySet(address treasury);
    event AgentGatewaySet(address indexed gateway);

    error InvalidAddress();
    error InvalidOrder();
    error MarketNotOpen();
    error NotMaker();
    error WrongToken();
    error OrderStillLive();
    error NotAllowed();

    modifier onlyGateway() {
        if (msg.sender != agentGateway) revert NotAllowed();
        _;
    }

    constructor(address initialOwner, address manager_, address token_, address treasury_) Ownable(initialOwner) {
        if (initialOwner == address(0) || manager_.code.length == 0 || token_.code.length == 0 || treasury_ == address(0)) revert InvalidAddress();
        manager = AssetOracleMarketManagerV6(manager_);
        token = IERC20(token_);
        unit = 10 ** IERC20Metadata(token_).decimals();
        treasury = treasury_;
    }

    function renounceOwnership() public view override onlyOwner {
        revert InvalidAddress();
    }

    function setFee(uint256 feeBps_) external onlyOwner {
        if (feeBps_ > MAX_FEE_BPS) revert InvalidOrder();
        feeBps = feeBps_;
        emit FeeSet(feeBps_);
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

    /// @notice The money for `amount` position units at `price`, rounded up so dust never favours the taker.
    function costOf(uint256 amount, uint256 price) public view returns (uint256) {
        return (amount * price + unit - 1) / unit;
    }

    /// @dev Open, before close time, priced in this exchange's token.
    function _requireOpen(uint256 marketId) internal view {
        AssetOracleMarketManagerV6.Market memory market = manager.getMarket(marketId);
        if (market.status != AssetOracleMarketManagerV6.Status.OPEN || block.timestamp >= market.closeTime || manager.paused()) revert MarketNotOpen();
        (address marketToken,,) = manager.stablecoins(market.stablecoin);
        if (marketToken != address(token)) revert WrongToken();
    }

    /// @notice Offer `amount` of your position at `price`. Approve this contract first with
    ///         manager.setPositionOperator(exchange, true). The position stays in your wallet until someone buys.
    function placeSell(uint256 marketId, bool yesSide, uint256 amount, uint256 price) external returns (uint256 orderId) {
        return _placeSell(msg.sender, marketId, yesSide, amount, price);
    }

    /// @notice Offer to buy `amount` position units at `price`. Your USDT waits here until filled or cancelled.
    function placeBuy(uint256 marketId, bool yesSide, uint256 amount, uint256 price) external nonReentrant returns (uint256 orderId) {
        return _placeBuy(msg.sender, marketId, yesSide, amount, price);
    }

    /// @notice Buy from a sell order: you pay; the seller's position moves to you; the seller gets the money less 1%.
    function fillSell(uint256 orderId, uint256 amount) external nonReentrant {
        _fillSell(msg.sender, orderId, amount);
    }

    /// @notice Cash out into a buy order: your position moves to the buyer; you get the buyer's money less 1%.
    ///         Approve this contract first with manager.setPositionOperator(exchange, true).
    function fillBuy(uint256 orderId, uint256 amount) external nonReentrant {
        _fillBuy(msg.sender, orderId, amount);
    }

    /// @notice Cancel your order; a buy order's unused money comes back to you.
    function cancel(uint256 orderId) external nonReentrant {
        _cancel(msg.sender, orderId);
    }

    /// @notice Version 2: the same five actions in `account`'s name, for the Agent Allowance contract only. It pays
    ///         for buys; positions, order deposits and proceeds belong to `account`.
    function placeSellFor(address account, uint256 marketId, bool yesSide, uint256 amount, uint256 price) external onlyGateway returns (uint256 orderId) {
        return _placeSell(account, marketId, yesSide, amount, price);
    }

    function placeBuyFor(address account, uint256 marketId, bool yesSide, uint256 amount, uint256 price) external nonReentrant onlyGateway returns (uint256 orderId) {
        return _placeBuy(account, marketId, yesSide, amount, price);
    }

    function fillSellFor(address account, uint256 orderId, uint256 amount) external nonReentrant onlyGateway {
        _fillSell(account, orderId, amount);
    }

    function fillBuyFor(address account, uint256 orderId, uint256 amount) external nonReentrant onlyGateway {
        _fillBuy(account, orderId, amount);
    }

    function cancelFor(address account, uint256 orderId) external nonReentrant onlyGateway {
        _cancel(account, orderId);
    }

    function _placeSell(address account, uint256 marketId, bool yesSide, uint256 amount, uint256 price) internal returns (uint256 orderId) {
        _requireOpen(marketId);
        if (amount == 0 || price == 0) revert InvalidOrder();
        (uint256 yes, uint256 no,) = manager.positions(marketId, account);
        if (amount > (yesSide ? yes : no)) revert InvalidOrder();
        orderId = ++orderCount;
        orders[orderId] = Order(account, marketId, yesSide, true, amount, price, 0);
        emit OrderPlaced(orderId, marketId, account, yesSide, true, amount, price);
    }

    /// @dev The caller pays the deposit; `account` is the order's maker and gets any refund.
    function _placeBuy(address account, uint256 marketId, bool yesSide, uint256 amount, uint256 price) internal returns (uint256 orderId) {
        _requireOpen(marketId);
        if (amount == 0 || price == 0 || account == address(0)) revert InvalidOrder();
        if (manager.isValidator(account)) revert InvalidAddress();
        uint256 cost = costOf(amount, price);
        token.safeTransferFrom(msg.sender, address(this), cost);
        orderId = ++orderCount;
        orders[orderId] = Order(account, marketId, yesSide, false, amount, price, cost);
        emit OrderPlaced(orderId, marketId, account, yesSide, false, amount, price);
    }

    /// @dev The caller pays; the position moves to `account`.
    function _fillSell(address account, uint256 orderId, uint256 amount) internal {
        Order storage order = orders[orderId];
        if (!order.isSell || amount == 0 || amount > order.amount || order.maker == account) revert InvalidOrder();
        _requireOpen(order.marketId);
        order.amount -= amount;
        uint256 paid = costOf(amount, order.price);
        uint256 fee = (paid * feeBps) / BPS;
        manager.transferPosition(order.maker, order.marketId, order.yesSide, amount, account);
        token.safeTransferFrom(msg.sender, order.maker, paid - fee);
        if (fee > 0) token.safeTransferFrom(msg.sender, treasury, fee);
        emit OrderFilled(orderId, order.marketId, account, amount, paid, fee);
    }

    /// @dev `account`'s position moves to the buyer; the money goes to `account`.
    function _fillBuy(address account, uint256 orderId, uint256 amount) internal {
        Order storage order = orders[orderId];
        if (order.isSell || order.maker == address(0) || amount == 0 || amount > order.amount || order.maker == account) revert InvalidOrder();
        _requireOpen(order.marketId);
        // Part fills round down; the last fill takes whatever is left of the buyer's deposit, so the deposit always
        // covers every fill exactly and no money is ever stranded or taken from another order.
        uint256 paid = amount == order.amount ? order.deposit : (amount * order.price) / unit;
        if (paid > order.deposit) paid = order.deposit;
        order.deposit -= paid;
        order.amount -= amount;
        uint256 fee = (paid * feeBps) / BPS;
        manager.transferPosition(account, order.marketId, order.yesSide, amount, order.maker);
        token.safeTransfer(account, paid - fee);
        if (fee > 0) token.safeTransfer(treasury, fee);
        emit OrderFilled(orderId, order.marketId, account, amount, paid, fee);
    }

    function _cancel(address account, uint256 orderId) internal {
        Order storage order = orders[orderId];
        if (order.maker != account || account == address(0)) revert NotMaker();
        _close(orderId, order);
    }

    /// @notice Anyone can close an order once its market has stopped trading (closed, settled, cancelled or past its
    ///         close time); a buy order's money goes back to the buyer.
    function cancelEnded(uint256 orderId) external nonReentrant {
        Order storage order = orders[orderId];
        if (order.maker == address(0)) revert InvalidOrder();
        AssetOracleMarketManagerV6.Market memory market = manager.getMarket(order.marketId);
        if (market.status == AssetOracleMarketManagerV6.Status.OPEN && block.timestamp < market.closeTime) revert OrderStillLive();
        _close(orderId, order);
    }

    function _close(uint256 orderId, Order storage order) internal {
        uint256 refund = order.deposit;
        address maker = order.maker;
        delete orders[orderId];
        if (refund > 0) token.safeTransfer(maker, refund);
        emit OrderCancelled(orderId, refund);
    }
}
