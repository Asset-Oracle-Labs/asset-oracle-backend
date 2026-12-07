// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title Asset Oracle Test USDC (tUSDC)
/// @notice Testnet-only token with no value. Anyone can claim 100 tUSDC once every 24 hours, so testers never
///         depend on another team's faucet. There is no owner, no admin and no other way to create tokens.
///         It refuses to be deployed on Asset Chain mainnet (chain 42420).
contract TestUSDC is ERC20 {
    uint256 public constant CLAIM_AMOUNT = 100 * 10 ** 6;
    uint256 public constant CLAIM_INTERVAL = 24 hours;
    uint256 private constant ASSET_CHAIN_MAINNET = 42420;

    /// @notice When each wallet last claimed (0 = never).
    mapping(address => uint256) public lastClaimAt;

    event Claimed(address indexed account, uint256 amount);

    error MainnetNotAllowed();
    error ClaimTooSoon(uint256 nextClaimAt);

    constructor() ERC20("Asset Oracle Test USDC", "tUSDC") {
        if (block.chainid == ASSET_CHAIN_MAINNET) revert MainnetNotAllowed();
    }

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    /// @notice The earliest time `account` can claim again (0 = now).
    function nextClaimAt(address account) public view returns (uint256) {
        uint256 last = lastClaimAt[account];
        return last == 0 ? 0 : last + CLAIM_INTERVAL;
    }

    /// @notice Claim 100 tUSDC to your own wallet. Once every 24 hours per wallet.
    function claim() external {
        uint256 next = nextClaimAt(msg.sender);
        if (next != 0 && block.timestamp < next) revert ClaimTooSoon(next);
        lastClaimAt[msg.sender] = block.timestamp;
        _mint(msg.sender, CLAIM_AMOUNT);
        emit Claimed(msg.sender, CLAIM_AMOUNT);
    }
}
