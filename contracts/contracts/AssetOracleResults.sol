// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {AssetOracleMarketManagerV6} from "./AssetOracleMarketManagerV6.sol";

/**
 * @title AssetOracleResults
 * @notice Free, read-only access to Asset Oracle's verified results for other apps (owner's approval, 7 Dec 2026).
 *         Every result here was decided by Asset Oracle Verify's validators and settled in Markets V6. Reading costs
 *         nothing and changes nothing; this contract holds no money and has no owner.
 */
contract AssetOracleResults {
    AssetOracleMarketManagerV6 public immutable manager;

    /// @notice FINAL: the result is settled and will not change. PENDING: not decided yet. VOID: no result (the market
    ///         was cancelled, closed with one side, or the validators could not decide).
    enum State { PENDING, FINAL, VOID }

    struct Result {
        uint256 marketId;
        State state;
        bool yes; // the answer when FINAL
        string question;
        string rules;
        string evidenceSource;
        bytes32 evidenceHash;
        uint64 closeTime;
        uint64 resolvedAt;
    }

    error InvalidAddress();
    error TooMany();

    constructor(address manager_) {
        if (manager_.code.length == 0) revert InvalidAddress();
        manager = AssetOracleMarketManagerV6(manager_);
    }

    /// @notice The result of one question (a market) by its id.
    function resultOf(uint256 marketId) public view returns (Result memory result) {
        AssetOracleMarketManagerV6.Market memory market = manager.getMarket(marketId);
        result.marketId = marketId;
        result.question = market.question;
        result.rules = market.resolutionRules;
        result.evidenceSource = market.evidenceSource;
        result.closeTime = market.closeTime;
        if (market.status == AssetOracleMarketManagerV6.Status.SETTLED) {
            if (market.outcome == AssetOracleMarketManagerV6.Outcome.YES || market.outcome == AssetOracleMarketManagerV6.Outcome.NO) {
                result.state = State.FINAL;
                result.yes = market.outcome == AssetOracleMarketManagerV6.Outcome.YES;
                result.evidenceHash = market.evidenceHash;
                result.resolvedAt = market.resolvedAt;
            } else {
                result.state = State.VOID;
            }
        } else if (market.status == AssetOracleMarketManagerV6.Status.REFUNDABLE || market.status == AssetOracleMarketManagerV6.Status.CANCELLED) {
            result.state = State.VOID;
        }
    }

    /// @notice Several results at once (at most 50).
    function resultsOf(uint256[] calldata marketIds) external view returns (Result[] memory results) {
        if (marketIds.length > 50) revert TooMany();
        results = new Result[](marketIds.length);
        for (uint256 i = 0; i < marketIds.length; i++) results[i] = resultOf(marketIds[i]);
    }

    /// @notice True only when the market settled with YES; reverts if it has no final answer yet (so a caller can
    ///         never mistake "not decided" for NO).
    function isYes(uint256 marketId) external view returns (bool) {
        Result memory result = resultOf(marketId);
        require(result.state == State.FINAL, "Asset Oracle: no final result");
        return result.yes;
    }
}
