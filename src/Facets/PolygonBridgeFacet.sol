// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity ^0.8.17;

import { ILiFi } from "../Interfaces/ILiFi.sol";
import { IRootChainManager } from "../Interfaces/IRootChainManager.sol";
import { LibAsset, IERC20 } from "../Libraries/LibAsset.sol";
import { ReentrancyGuard } from "../Helpers/ReentrancyGuard.sol";
import { SwapperV2, LibSwap } from "../Helpers/SwapperV2.sol";
import { Validatable } from "../Helpers/Validatable.sol";

/// @title PolygonBridgeFacet
/// @author LI.FI (https://li.fi)
/// @notice Provides functionality for bridging through the Polygon PoS Bridge
/// @dev This contract is not intended to custody user funds; any balance it holds is
///      transient within a single transaction.
/// @custom:version 2.0.0
contract PolygonBridgeFacet is ILiFi, ReentrancyGuard, SwapperV2, Validatable {
    /// Storage ///

    /// @notice The contract address of the RootChainManager on the source chain.
    IRootChainManager public immutable ROOT_CHAIN_MANAGER;

    /// Constructor ///

    /// @notice Initialize the contract.
    /// @param _rootChainManager The contract address of the RootChainManager on the source chain.
    constructor(IRootChainManager _rootChainManager) {
        ROOT_CHAIN_MANAGER = _rootChainManager;
    }

    /// External Methods ///

    /// @notice Bridges tokens via Polygon Bridge
    /// @param _bridgeData Data containing core information for bridging
    function startBridgeTokensViaPolygonBridge(
        ILiFi.BridgeData memory _bridgeData
    )
        external
        payable
        nonReentrant
        refundExcessNative(payable(msg.sender))
        doesNotContainSourceSwaps(_bridgeData)
        doesNotContainDestinationCalls(_bridgeData)
        validateBridgeData(_bridgeData)
    {
        LibAsset.depositAsset(
            _bridgeData.sendingAssetId,
            _bridgeData.minAmount
        );
        _startBridge(_bridgeData);
    }

    /// @notice Performs a swap before bridging via Polygon Bridge
    /// @param _bridgeData Data containing core information for bridging
    /// @param _swapData An array of swap related data for performing swaps before bridging
    function swapAndStartBridgeTokensViaPolygonBridge(
        ILiFi.BridgeData memory _bridgeData,
        LibSwap.SwapData[] calldata _swapData
    )
        external
        payable
        nonReentrant
        refundExcessNative(payable(msg.sender))
        containsSourceSwaps(_bridgeData)
        doesNotContainDestinationCalls(_bridgeData)
        validateBridgeData(_bridgeData)
    {
        _bridgeData.minAmount = _depositAndSwap(
            _bridgeData.transactionId,
            _bridgeData.minAmount,
            _swapData,
            payable(msg.sender)
        );
        _startBridge(_bridgeData);
    }

    /// Private Methods ///

    /// @dev Contains the business logic for the bridge via Polygon Bridge
    /// @param _bridgeData Data containing core information for bridging
    function _startBridge(ILiFi.BridgeData memory _bridgeData) private {
        if (LibAsset.isNativeAsset(_bridgeData.sendingAssetId)) {
            ROOT_CHAIN_MANAGER.depositEtherFor{ value: _bridgeData.minAmount }(
                _bridgeData.receiver
            );
        } else {
            // Bridge governance can re-point a token's type or a type's predicate at
            // any time, so the spender is resolved in the same transaction as the deposit.
            // An unmapped token resolves to address(0), which LibAsset rejects.
            // The approval is exact so no allowance outlives the deposit: a predicate
            // governance retires later must not keep a standing allowance from the diamond.
            address predicate = ROOT_CHAIN_MANAGER.typeToPredicate(
                ROOT_CHAIN_MANAGER.tokenToType(_bridgeData.sendingAssetId)
            );

            LibAsset.approveERC20(
                IERC20(_bridgeData.sendingAssetId),
                predicate,
                _bridgeData.minAmount,
                _bridgeData.minAmount
            );

            ROOT_CHAIN_MANAGER.depositFor(
                _bridgeData.receiver,
                _bridgeData.sendingAssetId,
                abi.encode(_bridgeData.minAmount)
            );
        }

        emit LiFiTransferStarted(_bridgeData);
    }
}
