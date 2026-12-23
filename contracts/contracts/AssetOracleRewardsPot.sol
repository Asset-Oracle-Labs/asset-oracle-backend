// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

/**
 * @title AssetOracleRewardsPot
 * @notice Holds the shared part of Asset Oracle's trading fees (40% of each released trading fee from Markets V7) and
 *         pays ambassadors and affiliates their weekly referral earnings. Approved by the founder on 21 Dec 2026.
 *
 *         Each week the site works out every earner's share (only real, unflagged referrals) and the poster (the bot
 *         wallet) posts one Merkle root with the week's total. The week becomes claimable 24 hours later. During those
 *         24 hours the owner or the guardian can cancel the week, and at any time they can freeze one wallet without
 *         stopping anyone else. Each earner claims from their own wallet; nobody can claim for them.
 *
 *         Money can leave the pot only in two ways: a claim by the earner named in a posted week (up to that week's
 *         total), or a return of the unallocated balance (what nobody earned) to the treasury. The poster can never
 *         post more than the pot's unallocated balance. A week's unclaimed balance becomes unallocated again 180 days
 *         after it became claimable.
 * @dev Leaf: keccak256(bytes.concat(keccak256(abi.encode(uint256 weekId, address account, uint256 amount)))), the
 *      same as OpenZeppelin's StandardMerkleTree with types ["uint256", "address", "uint256"]. One pot per token.
 */
contract AssetOracleRewardsPot is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant CLAIM_DELAY = 24 hours;
    uint256 public constant CLAIM_WINDOW = 180 days;
    uint256 public constant MAX_BATCH = 52;
    /// @notice A new treasury takes effect only this long after it is announced, so a wrong or hostile change can be
    ///         seen and cancelled before any money can go there.
    uint256 public constant TREASURY_DELAY = 48 hours;

    struct Week {
        bytes32 root;
        uint256 total;
        uint256 claimed;
        uint64 postedAt;
        bool cancelled;
        bool closed;
    }

    /// @notice The token paid out (USDT on mainnet). Fixed at deployment.
    IERC20 public immutable token;
    address public treasury;
    /// @notice A treasury announced by the owner, and when it can take effect (zero when none is pending).
    address public pendingTreasury;
    uint64 public treasuryChangeAt;
    /// @notice Posts weekly roots and may return the unallocated balance to the treasury. Cannot move money elsewhere.
    address public poster;
    /// @notice May freeze a wallet or cancel a week during its 24-hour wait, like the owner.
    address public guardian;

    /// @notice Posted weeks by id (the week's start, Monday 00:00 Lagos time, as a Unix timestamp).
    mapping(uint256 => Week) public weekInfo;
    mapping(uint256 => mapping(address => bool)) public hasClaimed;
    mapping(address => bool) public frozen;
    /// @notice Sum still owed to earners across posted weeks that are not cancelled or closed.
    uint256 public allocated;

    event WeekPosted(uint256 indexed weekId, bytes32 root, uint256 total);
    event WeekCancelled(uint256 indexed weekId, uint256 released);
    event WeekClosed(uint256 indexed weekId, uint256 released);
    event Claimed(uint256 indexed weekId, address indexed account, uint256 amount);
    event FrozenSet(address indexed account, bool frozen, string reason);
    event ReturnedToTreasury(address indexed treasury, uint256 amount);
    event TreasurySet(address indexed treasury);
    event TreasuryChangeAnnounced(address indexed treasury, uint64 effectiveAt);
    event TreasuryChangeCancelled(address indexed treasury);
    event OtherTokenSwept(address indexed token, address indexed treasury, uint256 amount);
    event PosterSet(address indexed poster);
    event GuardianSet(address indexed guardian);

    error InvalidAddress();
    error NotAllowed();
    error InvalidWeek();
    error NotClaimable();
    error AlreadyClaimed();
    error AccountFrozen();
    error InvalidProof();
    error AmountTooLarge();
    error OwnershipCannotBeRenounced();
    error LengthMismatch();
    error TooEarly();
    error ReasonRequired();

    constructor(address initialOwner, address token_, address treasury_, address poster_, address guardian_)
        Ownable(initialOwner)
    {
        if (
            initialOwner == address(0) || token_.code.length == 0 || treasury_ == address(0) || poster_ == address(0)
                || guardian_ == address(0)
        ) revert InvalidAddress();
        token = IERC20(token_);
        treasury = treasury_;
        poster = poster_;
        guardian = guardian_;
        emit TreasurySet(treasury_);
        emit PosterSet(poster_);
        emit GuardianSet(guardian_);
    }

    function renounceOwnership() public view override onlyOwner {
        revert OwnershipCannotBeRenounced();
    }

    modifier onlyOwnerOrGuardian() {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAllowed();
        _;
    }

    // ----- Settings (owner) -----

    /// @notice Announce a new treasury. It takes effect with `applyTreasury` once TREASURY_DELAY has passed.
    function announceTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert InvalidAddress();
        pendingTreasury = treasury_;
        uint64 effectiveAt = uint64(block.timestamp + TREASURY_DELAY);
        treasuryChangeAt = effectiveAt;
        emit TreasuryChangeAnnounced(treasury_, effectiveAt);
    }

    /// @notice Put an announced treasury in place after the delay. Anyone may call it.
    function applyTreasury() external {
        address next = pendingTreasury;
        if (next == address(0)) revert InvalidAddress();
        if (block.timestamp < treasuryChangeAt) revert TooEarly();
        treasury = next;
        pendingTreasury = address(0);
        treasuryChangeAt = 0;
        emit TreasurySet(next);
    }

    /// @notice Drop an announced treasury before it takes effect. The owner or the guardian may.
    function cancelTreasuryChange() external onlyOwnerOrGuardian {
        address next = pendingTreasury;
        if (next == address(0)) revert InvalidAddress();
        pendingTreasury = address(0);
        treasuryChangeAt = 0;
        emit TreasuryChangeCancelled(next);
    }

    function setPoster(address poster_) external onlyOwner {
        if (poster_ == address(0)) revert InvalidAddress();
        poster = poster_;
        emit PosterSet(poster_);
    }

    function setGuardian(address guardian_) external onlyOwner {
        if (guardian_ == address(0)) revert InvalidAddress();
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    // ----- Balances -----

    /// @notice Send any other token sent here (for example a second stablecoin's share of fees) to the treasury. The
    ///         pot pays only its own token, so anything else would otherwise be stuck. Anyone may call it.
    function sweepOtherToken(IERC20 other) external nonReentrant {
        if (address(other) == address(token)) revert NotAllowed();
        uint256 amount = other.balanceOf(address(this));
        if (amount == 0) revert AmountTooLarge();
        other.safeTransfer(treasury, amount);
        emit OtherTokenSwept(address(other), treasury, amount);
    }

    /// @notice What the pot holds that no posted week has allocated: the part nobody earned yet.
    function unallocated() public view returns (uint256) {
        uint256 balance = token.balanceOf(address(this));
        return balance > allocated ? balance - allocated : 0;
    }

    /// @notice Send unallocated money (what nobody earned) to the treasury. Only ever to the treasury.
    function returnToTreasury(uint256 amount) external nonReentrant {
        if (msg.sender != owner() && msg.sender != poster) revert NotAllowed();
        if (amount == 0 || amount > unallocated()) revert AmountTooLarge();
        token.safeTransfer(treasury, amount);
        emit ReturnedToTreasury(treasury, amount);
    }

    // ----- Weeks -----

    /// @notice Post a week's earnings. Claimable after CLAIM_DELAY unless cancelled.
    function postWeek(uint256 weekId, bytes32 root, uint256 total) external {
        if (msg.sender != poster) revert NotAllowed();
        if (root == bytes32(0) || total == 0 || weekInfo[weekId].postedAt != 0) revert InvalidWeek();
        if (total > unallocated()) revert AmountTooLarge();
        weekInfo[weekId] = Week({root: root, total: total, claimed: 0, postedAt: uint64(block.timestamp), cancelled: false, closed: false});
        allocated += total;
        emit WeekPosted(weekId, root, total);
    }

    /// @notice Cancel a week during its 24-hour wait (for example if its numbers are wrong). A corrected week is then
    ///         posted under a new id.
    function cancelWeek(uint256 weekId) external onlyOwnerOrGuardian {
        Week storage w = weekInfo[weekId];
        if (w.postedAt == 0 || w.cancelled || block.timestamp >= uint256(w.postedAt) + CLAIM_DELAY) revert InvalidWeek();
        w.cancelled = true;
        allocated -= w.total;
        emit WeekCancelled(weekId, w.total);
    }

    /// @notice After the claim window, the week's unclaimed balance becomes unallocated again. Anyone may call.
    function closeWeek(uint256 weekId) external {
        Week storage w = weekInfo[weekId];
        if (w.postedAt == 0 || w.cancelled || w.closed) revert InvalidWeek();
        if (block.timestamp < uint256(w.postedAt) + CLAIM_DELAY + CLAIM_WINDOW) revert NotClaimable();
        w.closed = true;
        uint256 released = w.total - w.claimed;
        allocated -= released;
        emit WeekClosed(weekId, released);
    }

    /// @notice Stop (or allow again) claims by one wallet. Other wallets are not affected.
    /// @notice Freeze or unfreeze one wallet's claims. A freeze must give its reason, which is kept in the event log.
    ///         A wallet frozen past a week's 180-day window loses that week's unclaimed share when the week is closed.
    function setFrozen(address account, bool frozen_, string calldata reason) external onlyOwnerOrGuardian {
        if (frozen_ && bytes(reason).length == 0) revert ReasonRequired();
        frozen[account] = frozen_;
        emit FrozenSet(account, frozen_, reason);
    }

    /// @notice True when `weekId` can be claimed now (posted, 24 hours passed, not cancelled or closed).
    function isClaimable(uint256 weekId) public view returns (bool) {
        Week storage w = weekInfo[weekId];
        return w.postedAt != 0 && !w.cancelled && !w.closed && block.timestamp >= uint256(w.postedAt) + CLAIM_DELAY;
    }

    // ----- Claims (the earner's own wallet only) -----

    function claim(uint256 weekId, uint256 amount, bytes32[] calldata proof) external nonReentrant {
        uint256 paid = _claim(weekId, amount, proof);
        token.safeTransfer(msg.sender, paid);
    }

    function claimMany(uint256[] calldata weekIds, uint256[] calldata amounts, bytes32[][] calldata proofs)
        external
        nonReentrant
    {
        uint256 n = weekIds.length;
        if (n == 0 || n > MAX_BATCH || amounts.length != n || proofs.length != n) revert LengthMismatch();
        uint256 sum;
        for (uint256 i = 0; i < n; i++) {
            sum += _claim(weekIds[i], amounts[i], proofs[i]);
        }
        token.safeTransfer(msg.sender, sum);
    }

    function _claim(uint256 weekId, uint256 amount, bytes32[] calldata proof) internal returns (uint256) {
        if (frozen[msg.sender]) revert AccountFrozen();
        if (!isClaimable(weekId)) revert NotClaimable();
        if (hasClaimed[weekId][msg.sender]) revert AlreadyClaimed();
        Week storage w = weekInfo[weekId];
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(weekId, msg.sender, amount))));
        if (amount == 0 || !MerkleProof.verifyCalldata(proof, w.root, leaf)) revert InvalidProof();
        if (w.claimed + amount > w.total) revert AmountTooLarge();
        hasClaimed[weekId][msg.sender] = true;
        w.claimed += amount;
        allocated -= amount;
        emit Claimed(weekId, msg.sender, amount);
        return amount;
    }
}
