// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";

interface IAgentMarkets {
    function tradingFeeBps() external view returns (uint256);
    function stakeFor(address account, uint256 marketId, bool yesSide, uint256 stakeAmount) external;
}

interface IAgentQuickRounds {
    function token() external view returns (IERC20);
    function betFor(address account, uint64 round, bool up, uint256 amount) external;
}

interface IAgentExchange {
    function token() external view returns (IERC20);
    function unit() external view returns (uint256);
    function costOf(uint256 amount, uint256 price) external view returns (uint256);
    function orders(uint256 orderId) external view returns (
        address maker, uint256 marketId, bool yesSide, bool isSell, uint256 amount, uint256 price, uint256 deposit
    );
    function placeSellFor(address account, uint256 marketId, bool yesSide, uint256 amount, uint256 price) external returns (uint256);
    function placeBuyFor(address account, uint256 marketId, bool yesSide, uint256 amount, uint256 price) external returns (uint256);
    function fillSellFor(address account, uint256 orderId, uint256 amount) external;
    function fillBuyFor(address account, uint256 orderId, uint256 amount) external;
    function cancelFor(address account, uint256 orderId) external;
}

interface IAgentParlay {
    function token() external view returns (IERC20);
    function createFor(address account, uint256[] calldata marketIds, bool[] calldata sides, uint256 stake) external returns (uint256);
}

/**
 * @title AssetOracleAgentAllowance
 * @notice Lets a person's own AI agent act on Asset Oracle without a wallet tap per action, while the money stays in
 *         the person's wallet until each action and everything bought belongs to the person (next mainnet version,
 *         not deployed; one per chain).
 *
 *         Setting up (the person, from their own wallet, once per chain):
 *         1. Approve this contract to spend USDT, up to whatever they are willing to let an agent use.
 *         2. Call `grant` with the agent's address (a key the person's agent holds; Asset Oracle never has it) and
 *            their limits: daily budget, largest single action, most per market, which actions, how many actions a
 *            day, and an end date.
 *
 *         Each action after that: the agent signs an intent (EIP-712), Asset Oracle's rules service checks it the way
 *         the site checks a person's own action (play limits, breaks, country, market caps) and countersigns, and
 *         anyone submits both signatures to `execute`. This contract checks both signatures and every limit, pulls
 *         exactly the USDT the action needs from the person's wallet, and calls the market, Quick Rounds, exchange or
 *         parlay contract's "...For" function, which records the position, order or parlay in the person's own name.
 *         Neither key can act alone: the agent key without the countersignature is refused, and the rules service
 *         has no agent signature to use.
 *
 *         Cancelling: `revoke` ends one agent's allowance, `revokeAll` ends every allowance and every signed intent
 *         not yet sent, and the person can always drop their USDT approval to zero. None of this needs Asset Oracle.
 *
 * @dev Holds no funds between calls: every pull is spent in the same call, and the balance is checked to be
 *      unchanged at the end. Targets are fixed at deployment (Quick Rounds contracts included), so the owner can never
 *      point an allowance at another contract. The owner can only change the rules signer, the per-chain ceiling and
 *      the pause switch, none of which can move a person's money. Claims need no allowance: market payouts are
 *      pushed, and Quick Rounds `claimFor` and parlay `withdrawFor` pay only the owner and are open to anyone.
 */
contract AssetOracleAgentAllowance is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Action numbers. An allowance lists the actions it permits as bits (1 << action).
    uint8 public constant ACTION_STAKE = 0;
    uint8 public constant ACTION_QUICK_BET = 1;
    uint8 public constant ACTION_PLACE_BUY = 2;
    uint8 public constant ACTION_PLACE_SELL = 3;
    uint8 public constant ACTION_FILL_SELL = 4;
    uint8 public constant ACTION_FILL_BUY = 5;
    uint8 public constant ACTION_CANCEL_ORDER = 6;
    uint8 public constant ACTION_PARLAY = 7;
    uint8 internal constant ACTION_COUNT = 8;

    uint256 internal constant BPS = 10_000;
    /// @notice The longest an allowance may last.
    uint64 public constant MAX_DURATION = 180 days;
    /// @notice The most Quick Rounds contracts one deployment serves.
    uint256 internal constant MAX_QUICK_ROUNDS = 16;

    /// @notice EIP-712 domain: name "Asset Oracle Agent Allowance", version "1", this chain and this contract.
    ///         (Written out because OpenZeppelin's EIP712 needs a newer EVM than Asset Chain runs.)
    bytes32 internal constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 internal constant NAME_HASH = keccak256("Asset Oracle Agent Allowance");
    bytes32 internal constant VERSION_HASH = keccak256("1");

    bytes32 public constant INTENT_TYPEHASH = keccak256(
        "Intent(address user,address agent,uint8 action,uint256 marketId,bytes data,uint256 maxSpend,uint256 nonce,uint64 deadline,uint64 epoch,uint64 grantId)"
    );

    struct Limits {
        uint128 dailyBudget; // most USDT the agent may spend per UTC day (token units)
        uint128 perAction; // most for one action
        uint128 perMarket; // most into one market by this agent, across grants
        uint32 actions; // bit (1 << action) for each permitted action
        uint32 maxActionsPerDay; // most actions per UTC day
        uint64 validUntil; // unix seconds
        uint16 minSellPriceBps; // lowest price for selling a position (PLACE_SELL, FILL_BUY), in basis points of one token per unit
        uint16 maxBuyPriceBps; // highest price for buying a position (PLACE_BUY, FILL_SELL), in basis points of one token per unit
    }

    struct Grant {
        Limits limits;
        uint64 epoch; // must equal epochOf[user]; revokeAll moves it on
        uint64 id; // unique per grant (per-market totals are kept per person and agent, so they carry over)
        bool active;
    }

    struct Intent {
        address user;
        address agent;
        uint8 action;
        uint256 marketId; // the market the action is about (0 for Quick Rounds and order cancels)
        bytes data; // the action's own arguments, abi-encoded (see execute)
        uint256 maxSpend; // most USDT this action may take from the user
        uint256 nonce; // any unused number; each (user, nonce) works once
        uint64 deadline; // unix seconds after which the intent is refused
        uint64 epoch; // the person's epochOf when signed; revokeAll moves it on, so older intents stop working
        uint64 grantId; // the grant this intent was signed under; a new grant to the same agent does not revive it
    }

    IERC20 public immutable token;
    IAgentMarkets public immutable markets;
    IAgentExchange public immutable exchange;
    IAgentParlay public immutable parlay;
    /// @notice One whole position unit on the exchange (10**decimals), the base for the price limits.
    uint256 public immutable priceUnit;
    mapping(address => bool) public isQuickRounds;
    address[] internal quickRoundsList;

    /// @notice Asset Oracle's countersigning key. Zero stops every agent action.
    address public rulesSigner;
    /// @notice The highest daily budget any allowance may use on this chain (token units).
    uint256 public ceiling;
    /// @notice When true, no agent actions. Granting and cancelling still work.
    bool public paused;

    mapping(address => mapping(address => Grant)) internal grants;
    mapping(address => uint64) public epochOf;
    uint64 public grantCount;
    /// @notice user => agent => UTC day => USDT spent / actions taken.
    mapping(address => mapping(address => mapping(uint256 => uint256))) public spentOnDay;
    mapping(address => mapping(address => mapping(uint256 => uint256))) public actionsOnDay;
    /// @notice user => agent => market id => USDT that agent has put into that market for that user. Kept across
    ///         grants, so revoking and granting again does not reset the per-market limit (external review AOA-04).
    mapping(address => mapping(address => mapping(uint256 => uint256))) public spentOnMarket;
    mapping(address => mapping(uint256 => bool)) public nonceUsed;

    event AllowanceGranted(address indexed user, address indexed agent, uint64 indexed grantId, Limits limits);
    event AllowanceRevoked(address indexed user, address indexed agent);
    event AllRevoked(address indexed user, uint64 epoch);
    event NonceCancelled(address indexed user, uint256 nonce);
    event AgentAction(address indexed user, address indexed agent, uint8 indexed action, uint256 marketId, uint256 spent, uint256 nonce);
    event RulesSignerSet(address indexed signer);
    event CeilingSet(uint256 ceiling);
    event PausedSet(bool paused);

    error InvalidAddress();
    error InvalidLimits();
    error NoAllowance();
    error ActionNotAllowed();
    error Expired();
    error NonceUsed();
    error BadSignature();
    error OverLimit();
    error InvalidIntent();
    error AgentsPaused();
    error BalanceChanged();
    error PriceOutOfBounds();

    constructor(
        address initialOwner,
        address token_,
        address markets_,
        address exchange_,
        address parlay_,
        address[] memory quickRounds_,
        address rulesSigner_,
        uint256 ceiling_
    ) Ownable(initialOwner) {
        if (initialOwner == address(0) || token_.code.length == 0 || markets_.code.length == 0 || exchange_.code.length == 0
            || parlay_.code.length == 0 || rulesSigner_ == address(0)) revert InvalidAddress();
        // Every target must settle in the same token, or an action would pull one token and pay in another.
        if (address(IAgentExchange(exchange_).token()) != token_ || address(IAgentParlay(parlay_).token()) != token_) revert InvalidAddress();
        if (quickRounds_.length > MAX_QUICK_ROUNDS) revert InvalidAddress();
        token = IERC20(token_);
        markets = IAgentMarkets(markets_);
        exchange = IAgentExchange(exchange_);
        parlay = IAgentParlay(parlay_);
        priceUnit = IAgentExchange(exchange_).unit();
        for (uint256 i = 0; i < quickRounds_.length; i++) {
            address qr = quickRounds_[i];
            if (qr.code.length == 0 || isQuickRounds[qr] || address(IAgentQuickRounds(qr).token()) != token_) revert InvalidAddress();
            isQuickRounds[qr] = true;
            quickRoundsList.push(qr);
        }
        rulesSigner = rulesSigner_;
        ceiling = ceiling_;
        emit RulesSignerSet(rulesSigner_);
        emit CeilingSet(ceiling_);
    }

    // ------------------------------------------------------------------ the person

    /// @notice Give `agent` an allowance with `limits`, replacing any earlier one for that agent.
    function grant(address agent, Limits calldata limits) external {
        // External review AOA-03: the agent can't be the rules key (one key would then pass both checks) or this
        // contract.
        if (agent == address(0) || agent == msg.sender || agent == rulesSigner || agent == address(this)) revert InvalidAddress();
        if (
            limits.dailyBudget == 0 || limits.dailyBudget > ceiling || limits.perAction == 0
                || limits.perAction > limits.dailyBudget || limits.perMarket == 0 || limits.actions == 0
                || limits.actions >= (uint32(1) << ACTION_COUNT) || limits.maxActionsPerDay == 0
                || limits.validUntil <= block.timestamp || limits.validUntil > block.timestamp + MAX_DURATION
        ) revert InvalidLimits();
        // Selling a position or buying one needs a price limit the person chose, so a misused agent key can't sell
        // their positions for next to nothing or buy worthless ones at any price.
        uint32 sells = (uint32(1) << ACTION_PLACE_SELL) | (uint32(1) << ACTION_FILL_BUY);
        uint32 buys = (uint32(1) << ACTION_PLACE_BUY) | (uint32(1) << ACTION_FILL_SELL);
        if (limits.actions & sells != 0 && (limits.minSellPriceBps == 0 || limits.minSellPriceBps > BPS)) revert InvalidLimits();
        if (limits.actions & buys != 0 && (limits.maxBuyPriceBps == 0 || limits.maxBuyPriceBps > BPS)) revert InvalidLimits();
        uint64 id = ++grantCount;
        grants[msg.sender][agent] = Grant(limits, epochOf[msg.sender], id, true);
        emit AllowanceGranted(msg.sender, agent, id, limits);
    }

    /// @notice End `agent`'s allowance now.
    function revoke(address agent) external {
        if (!grants[msg.sender][agent].active) revert NoAllowance();
        delete grants[msg.sender][agent];
        emit AllowanceRevoked(msg.sender, agent);
    }

    /// @notice End every allowance and every signed intent not yet sent, in one transaction.
    function revokeAll() external {
        uint64 epoch = ++epochOf[msg.sender];
        emit AllRevoked(msg.sender, epoch);
    }

    /// @notice Refuse one signed intent before it is sent.
    function cancelNonce(uint256 nonce) external {
        nonceUsed[msg.sender][nonce] = true;
        emit NonceCancelled(msg.sender, nonce);
    }

    // ------------------------------------------------------------------ agent actions

    /// @notice Carry out one intent signed by the person's agent and countersigned by Asset Oracle's rules service.
    ///         Anyone may submit it (usually Asset Oracle's relayer, so the agent needs no gas).
    /// @dev `data` per action:
    ///      STAKE        (bool yesSide, uint256 stake)                      spends stake + trading fee
    ///      QUICK_BET    (address quickRounds, uint64 round, bool up, uint256 amount)   spends amount
    ///      PLACE_BUY    (bool yesSide, uint256 amount, uint256 price)      spends exchange.costOf(amount, price)
    ///      PLACE_SELL   (bool yesSide, uint256 amount, uint256 price)      spends nothing
    ///      FILL_SELL    (uint256 orderId, uint256 amount)                  spends exchange.costOf(amount, order price)
    ///      FILL_BUY     (uint256 orderId, uint256 amount)                  spends nothing; proceeds to the person
    ///      CANCEL_ORDER (uint256 orderId)                                  spends nothing; a deposit goes back to the person
    ///      PARLAY       (uint256[] marketIds, bool[] sides, uint256 stake) spends stake + pick 1's trading fee
    function execute(Intent calldata intent, bytes calldata agentSignature, bytes calldata rulesSignature) external nonReentrant {
        if (paused) revert AgentsPaused();
        if (block.timestamp > intent.deadline) revert Expired();
        Grant storage g = grants[intent.user][intent.agent];
        if (!g.active || g.epoch != epochOf[intent.user]) revert NoAllowance();
        // The intent names the epoch and grant it was signed under, so nothing signed before a revoke works again
        // after a new grant to the same agent.
        if (intent.epoch != g.epoch || intent.grantId != g.id) revert NoAllowance();
        Limits memory limits = g.limits;
        if (block.timestamp > limits.validUntil) revert Expired();
        if (intent.action >= ACTION_COUNT || limits.actions & (uint32(1) << intent.action) == 0) revert ActionNotAllowed();
        if (nonceUsed[intent.user][intent.nonce]) revert NonceUsed();
        nonceUsed[intent.user][intent.nonce] = true;

        bytes32 digest = intentDigest(intent);
        address signer = rulesSigner;
        if (signer == address(0)) revert AgentsPaused();
        // External review AOA-03: if the rules key was later set to an agent's address, that agent's actions stop.
        if (intent.agent == signer) revert BadSignature();
        if (!_validSignature(intent.agent, digest, agentSignature)) revert BadSignature();
        if (!_validSignature(signer, digest, rulesSignature)) revert BadSignature();

        uint256 day = block.timestamp / 1 days;
        if (++actionsOnDay[intent.user][intent.agent][day] > limits.maxActionsPerDay) revert OverLimit();

        // Work out the cost and check every limit before anything moves.
        _checkPrice(intent, limits);
        uint256 spent = costOf(intent);
        if (spent > 0) {
            if (spent > intent.maxSpend || spent > limits.perAction) revert OverLimit();
            uint256 dailyCap = limits.dailyBudget < ceiling ? limits.dailyBudget : ceiling;
            uint256 today = spentOnDay[intent.user][intent.agent][day] + spent;
            if (today > dailyCap) revert OverLimit();
            spentOnDay[intent.user][intent.agent][day] = today;
            if (intent.action == ACTION_PARLAY) {
                // A parlay's stake counts against every market it picks, not only the first.
                (uint256[] memory marketIds,,) = abi.decode(intent.data, (uint256[], bool[], uint256));
                for (uint256 i = 0; i < marketIds.length; i++) _addToMarket(intent, marketIds[i], spent, limits.perMarket);
            } else if (intent.marketId != 0) {
                _addToMarket(intent, intent.marketId, spent, limits.perMarket);
            }
        }

        uint256 balanceBefore = token.balanceOf(address(this));
        _act(intent, spent);
        if (token.balanceOf(address(this)) != balanceBefore) revert BalanceChanged();
        emit AgentAction(intent.user, intent.agent, intent.action, intent.marketId, spent, intent.nonce);
    }

    function _addToMarket(Intent calldata intent, uint256 marketId, uint256 spent, uint256 perMarket) internal {
        uint256 onMarket = spentOnMarket[intent.user][intent.agent][marketId] + spent;
        if (onMarket > perMarket) revert OverLimit();
        spentOnMarket[intent.user][intent.agent][marketId] = onMarket;
    }

    /// @dev Sales (PLACE_SELL at the intent's price, FILL_BUY at the order's price) must be at or above the person's
    ///      lowest sell price; purchases (PLACE_BUY, FILL_SELL) at or below their highest buy price.
    function _checkPrice(Intent calldata intent, Limits memory limits) internal view {
        uint8 action = intent.action;
        uint256 price;
        if (action == ACTION_PLACE_BUY || action == ACTION_PLACE_SELL) {
            (,, price) = abi.decode(intent.data, (bool, uint256, uint256));
        } else if (action == ACTION_FILL_SELL || action == ACTION_FILL_BUY) {
            (uint256 orderId,) = abi.decode(intent.data, (uint256, uint256));
            (,,,,, price,) = exchange.orders(orderId);
        } else {
            return;
        }
        bool selling = action == ACTION_PLACE_SELL || action == ACTION_FILL_BUY;
        if (selling ? price * BPS < uint256(limits.minSellPriceBps) * priceUnit : price * BPS > uint256(limits.maxBuyPriceBps) * priceUnit) {
            revert PriceOutOfBounds();
        }
    }

    /// @notice The USDT an intent would take from the person (0 for actions that spend nothing). Reverts on an intent
    ///         whose arguments do not fit its action.
    function costOf(Intent calldata intent) public view returns (uint256) {
        uint8 action = intent.action;
        if (action == ACTION_STAKE) {
            (, uint256 stake) = abi.decode(intent.data, (bool, uint256));
            return stake + (stake * markets.tradingFeeBps() + BPS - 1) / BPS;
        }
        if (action == ACTION_QUICK_BET) {
            (address qr,,, uint256 amount) = abi.decode(intent.data, (address, uint64, bool, uint256));
            if (!isQuickRounds[qr] || intent.marketId != 0) revert InvalidIntent();
            return amount;
        }
        if (action == ACTION_PLACE_BUY) {
            (, uint256 amount, uint256 price) = abi.decode(intent.data, (bool, uint256, uint256));
            return exchange.costOf(amount, price);
        }
        if (action == ACTION_FILL_SELL || action == ACTION_FILL_BUY) {
            (uint256 orderId, uint256 amount) = abi.decode(intent.data, (uint256, uint256));
            (, uint256 marketId,,,, uint256 price,) = exchange.orders(orderId);
            if (marketId != intent.marketId) revert InvalidIntent();
            return action == ACTION_FILL_SELL ? exchange.costOf(amount, price) : 0;
        }
        if (action == ACTION_PARLAY) {
            (uint256[] memory marketIds,, uint256 stake) = abi.decode(intent.data, (uint256[], bool[], uint256));
            if (marketIds.length == 0 || marketIds[0] != intent.marketId) revert InvalidIntent();
            return stake + (stake * markets.tradingFeeBps() + BPS - 1) / BPS;
        }
        if (action == ACTION_PLACE_SELL || action == ACTION_CANCEL_ORDER) return 0;
        revert InvalidIntent();
    }

    /// @dev Pulls exactly `spent` from the person, lets the target take it, and calls the target in the person's name.
    function _act(Intent calldata intent, uint256 spent) internal {
        uint8 action = intent.action;
        address user = intent.user;
        if (action == ACTION_STAKE) {
            (bool yesSide, uint256 stake) = abi.decode(intent.data, (bool, uint256));
            _pull(user, address(markets), spent);
            markets.stakeFor(user, intent.marketId, yesSide, stake);
            _clear(address(markets));
        } else if (action == ACTION_QUICK_BET) {
            (address qr, uint64 round, bool up, uint256 amount) = abi.decode(intent.data, (address, uint64, bool, uint256));
            _pull(user, qr, spent);
            IAgentQuickRounds(qr).betFor(user, round, up, amount);
            _clear(qr);
        } else if (action == ACTION_PLACE_BUY) {
            (bool yesSide, uint256 amount, uint256 price) = abi.decode(intent.data, (bool, uint256, uint256));
            _pull(user, address(exchange), spent);
            exchange.placeBuyFor(user, intent.marketId, yesSide, amount, price);
            _clear(address(exchange));
        } else if (action == ACTION_PLACE_SELL) {
            (bool yesSide, uint256 amount, uint256 price) = abi.decode(intent.data, (bool, uint256, uint256));
            exchange.placeSellFor(user, intent.marketId, yesSide, amount, price);
        } else if (action == ACTION_FILL_SELL) {
            (uint256 orderId, uint256 amount) = abi.decode(intent.data, (uint256, uint256));
            _pull(user, address(exchange), spent);
            exchange.fillSellFor(user, orderId, amount);
            _clear(address(exchange));
        } else if (action == ACTION_FILL_BUY) {
            (uint256 orderId, uint256 amount) = abi.decode(intent.data, (uint256, uint256));
            exchange.fillBuyFor(user, orderId, amount);
        } else if (action == ACTION_CANCEL_ORDER) {
            exchange.cancelFor(user, abi.decode(intent.data, (uint256)));
        } else {
            (uint256[] memory marketIds, bool[] memory sides, uint256 stake) = abi.decode(intent.data, (uint256[], bool[], uint256));
            _pull(user, address(parlay), spent);
            parlay.createFor(user, marketIds, sides, stake);
            _clear(address(parlay));
        }
    }

    /// @dev An ordinary key signs with ECDSA; a contract wallet answers ERC-1271. (OpenZeppelin's SignatureChecker
    ///      needs a newer EVM than Asset Chain runs, so this is the same check written out.)
    function _validSignature(address signer, bytes32 digest, bytes calldata signature) internal view returns (bool) {
        if (signer.code.length == 0) {
            (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, signature);
            return err == ECDSA.RecoverError.NoError && recovered == signer;
        }
        (bool ok, bytes memory result) = signer.staticcall(abi.encodeCall(IERC1271.isValidSignature, (digest, signature)));
        return ok && result.length >= 32 && abi.decode(result, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);
    }

    function _pull(address user, address spender, uint256 amount) internal {
        if (amount == 0) revert InvalidIntent();
        token.safeTransferFrom(user, address(this), amount);
        token.forceApprove(spender, amount);
    }

    function _clear(address spender) internal {
        token.forceApprove(spender, 0);
    }

    // ------------------------------------------------------------------ views

    /// @notice The EIP-712 digest both the agent and the rules service sign.
    function intentDigest(Intent calldata intent) public view returns (bytes32) {
        bytes32 structHash = keccak256(abi.encode(
            INTENT_TYPEHASH, intent.user, intent.agent, intent.action, intent.marketId, keccak256(intent.data),
            intent.maxSpend, intent.nonce, intent.deadline, intent.epoch, intent.grantId
        ));
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @notice Worked out on every call, so a chain split never lets an intent replay on the other side.
    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice `user`'s allowance for `agent`, whether it can act now, and what it has spent today.
    function allowanceOf(address user, address agent) external view returns (
        Limits memory limits, bool usable, uint64 grantId, uint256 spentToday, uint256 actionsToday, uint64 epoch
    ) {
        Grant storage g = grants[user][agent];
        limits = g.limits;
        usable = g.active && g.epoch == epochOf[user] && block.timestamp <= limits.validUntil && !paused && rulesSigner != address(0);
        grantId = g.id;
        uint256 day = block.timestamp / 1 days;
        spentToday = spentOnDay[user][agent][day];
        actionsToday = actionsOnDay[user][agent][day];
        epoch = g.epoch;
    }

    function quickRoundsContracts() external view returns (address[] memory) {
        return quickRoundsList;
    }

    // ------------------------------------------------------------------ owner (cannot move anyone's money)

    function renounceOwnership() public view override onlyOwner {
        revert InvalidAddress();
    }

    /// @notice Change the countersigning key (rotate it, or zero to stop every agent action).
    function setRulesSigner(address signer) external onlyOwner {
        rulesSigner = signer;
        emit RulesSignerSet(signer);
    }

    /// @notice The highest daily budget an allowance may use on this chain. Existing allowances above a lowered
    ///         ceiling are held to the ceiling.
    function setCeiling(uint256 ceiling_) external onlyOwner {
        ceiling = ceiling_;
        emit CeilingSet(ceiling_);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }
}
