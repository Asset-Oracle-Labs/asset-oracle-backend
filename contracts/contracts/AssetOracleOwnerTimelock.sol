// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/**
 * @title AssetOracleOwnerTimelock
 * @notice Owns every contract of the next set on one chain, in front of the owner's single secured wallet (owner,
 *         23 Dec 2026; final review AUD-M4 and section 6.2). Any owner change is scheduled first and can be carried
 *         out only 48 hours later, so a change nobody meant to make is visible (on the owner's Security page) in time
 *         to cancel it. The emergency actions stay instant:
 *
 *         - setPaused(bool) on any contract
 *         - setRulesSigner(address(0)) on the Agent Allowance (stops every agent action)
 *         - setCeiling to a lower value on the Agent Allowance
 *         - cancelValidatorReplacement (Verify), cancelOperatorChange (Quick Rounds), cancelMarket (Markets),
 *           cancelWeek and cancelTreasuryChange (rewards pot)
 *         - acceptOwnership, so this contract can take over the set in one call
 *
 *         The admin (the owner's wallet) schedules and carries out changes and makes the instant calls. The admin or
 *         the canceller (a second, separate wallet) can cancel anything scheduled. The admin and canceller can only be
 *         changed through the same 48-hour delay. Holds no money and has no other powers.
 */
contract AssetOracleOwnerTimelock {
    uint256 public constant DELAY = 48 hours;
    /// @notice A scheduled change can be carried out up to this long after it becomes ready, then it lapses.
    uint256 public constant GRACE_PERIOD = 14 days;

    address public admin;
    address public canceller;
    /// @notice Operation id => the time it can be carried out (zero: not scheduled).
    mapping(bytes32 => uint256) public readyAt;

    event Scheduled(bytes32 indexed id, address indexed target, bytes data, bytes32 salt, uint256 readyAt);
    event Executed(bytes32 indexed id, address indexed target, bytes data);
    event Cancelled(bytes32 indexed id);
    event CalledNow(address indexed target, bytes data);
    event AdminSet(address indexed admin);
    event CancellerSet(address indexed canceller);

    error NotAllowed();
    error InvalidAddress();
    error AlreadyScheduled();
    error NotReady();
    error Expired();
    error NotEmergency();
    error CallFailed(bytes reason);

    bytes4 private constant SET_PAUSED = bytes4(keccak256("setPaused(bool)"));
    bytes4 private constant SET_RULES_SIGNER = bytes4(keccak256("setRulesSigner(address)"));
    bytes4 private constant SET_CEILING = bytes4(keccak256("setCeiling(uint256)"));
    bytes4 private constant CEILING = bytes4(keccak256("ceiling()"));
    bytes4 private constant CANCEL_VALIDATOR_REPLACEMENT = bytes4(keccak256("cancelValidatorReplacement(uint256)"));
    bytes4 private constant CANCEL_OPERATOR_CHANGE = bytes4(keccak256("cancelOperatorChange()"));
    bytes4 private constant CANCEL_MARKET = bytes4(keccak256("cancelMarket(uint256,bytes32)"));
    bytes4 private constant CANCEL_WEEK = bytes4(keccak256("cancelWeek(uint256)"));
    bytes4 private constant CANCEL_TREASURY_CHANGE = bytes4(keccak256("cancelTreasuryChange()"));
    bytes4 private constant ACCEPT_OWNERSHIP = bytes4(keccak256("acceptOwnership()"));

    constructor(address admin_, address canceller_) {
        if (admin_ == address(0) || canceller_ == address(0) || admin_ == canceller_) revert InvalidAddress();
        admin = admin_;
        canceller = canceller_;
        emit AdminSet(admin_);
        emit CancellerSet(canceller_);
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAllowed();
        _;
    }

    /// @notice The id of an operation: the target, the call and a salt (so the same call can be scheduled twice).
    function operationId(address target, bytes calldata data, bytes32 salt) public pure returns (bytes32) {
        return keccak256(abi.encode(target, data, salt));
    }

    /// @notice Schedule a change. It can be carried out from DELAY after now until GRACE_PERIOD after that.
    function schedule(address target, bytes calldata data, bytes32 salt) external onlyAdmin returns (bytes32 id) {
        if (target.code.length == 0) revert InvalidAddress();
        id = operationId(target, data, salt);
        if (readyAt[id] != 0) revert AlreadyScheduled();
        uint256 at = block.timestamp + DELAY;
        readyAt[id] = at;
        emit Scheduled(id, target, data, salt, at);
    }

    /// @notice Carry out a scheduled change once its 48 hours have passed.
    function execute(address target, bytes calldata data, bytes32 salt) external onlyAdmin {
        bytes32 id = operationId(target, data, salt);
        uint256 at = readyAt[id];
        if (at == 0 || block.timestamp < at) revert NotReady();
        if (block.timestamp > at + GRACE_PERIOD) revert Expired();
        delete readyAt[id];
        _call(target, data);
        emit Executed(id, target, data);
    }

    /// @notice Drop a scheduled change. The admin or the canceller may.
    function cancel(bytes32 id) external {
        if (msg.sender != admin && msg.sender != canceller) revert NotAllowed();
        if (readyAt[id] == 0) revert NotReady();
        delete readyAt[id];
        emit Cancelled(id);
    }

    /// @notice An emergency action, at once (see the list above).
    function callNow(address target, bytes calldata data) external onlyAdmin {
        if (!isEmergency(target, data)) revert NotEmergency();
        _call(target, data);
        emit CalledNow(target, data);
    }

    /// @notice Accept every pending ownership offer in one call.
    function acceptOwnerships(address[] calldata targets) external onlyAdmin {
        bytes memory data = abi.encodeWithSelector(ACCEPT_OWNERSHIP);
        for (uint256 i = 0; i < targets.length; i++) {
            _call(targets[i], data);
            emit CalledNow(targets[i], data);
        }
    }

    /// @notice True for the calls that `callNow` makes at once.
    function isEmergency(address target, bytes calldata data) public view returns (bool) {
        if (data.length < 4) return false;
        bytes4 selector = bytes4(data[:4]);
        if (
            selector == SET_PAUSED || selector == CANCEL_VALIDATOR_REPLACEMENT || selector == CANCEL_OPERATOR_CHANGE
                || selector == CANCEL_MARKET || selector == CANCEL_WEEK || selector == CANCEL_TREASURY_CHANGE || selector == ACCEPT_OWNERSHIP
        ) return true;
        if (selector == SET_RULES_SIGNER) {
            if (data.length != 36) return false;
            return abi.decode(data[4:], (address)) == address(0);
        }
        if (selector == SET_CEILING) {
            if (data.length != 36) return false;
            (bool ok, bytes memory current) = target.staticcall(abi.encodeWithSelector(CEILING));
            if (!ok || current.length < 32) return false;
            return abi.decode(data[4:], (uint256)) < abi.decode(current, (uint256));
        }
        return false;
    }

    /// @notice Change the admin. Only through the 48-hour delay: schedule a call from this contract to itself.
    function setAdmin(address admin_) external {
        if (msg.sender != address(this)) revert NotAllowed();
        if (admin_ == address(0) || admin_ == canceller) revert InvalidAddress();
        admin = admin_;
        emit AdminSet(admin_);
    }

    /// @notice Change the canceller. Only through the 48-hour delay, like the admin.
    function setCanceller(address canceller_) external {
        if (msg.sender != address(this)) revert NotAllowed();
        if (canceller_ == address(0) || canceller_ == admin) revert InvalidAddress();
        canceller = canceller_;
        emit CancellerSet(canceller_);
    }

    function _call(address target, bytes memory data) private {
        (bool ok, bytes memory reason) = target.call(data);
        if (!ok) revert CallFailed(reason);
    }
}
