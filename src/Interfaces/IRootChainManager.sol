// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity ^0.8.17;

/// @title IRootChainManager
/// @notice Interface for the Polygon PoS bridge RootChainManager
/// @author LI.FI (https://li.fi)
/// @custom:version 2.0.0
/// @dev Shadows RootChainManager from maticnetwork/pos-portal
interface IRootChainManager {
    /// @notice Move ether from root to child chain, accepts ether transfer
    /// @dev Keep in mind this ether cannot be used to pay gas on child chain
    ///      Use Matic tokens deposited using plasma mechanism for that
    /// @param user address of account that should receive WETH on child chain
    function depositEtherFor(address user) external payable;

    /// @notice Move tokens from root to child chain
    /// @dev This mechanism supports arbitrary tokens as long as
    ///      its predicate has been registered and the token is mapped
    /// @param user address of account that should receive this deposit on child chain
    /// @param rootToken address of token that is being deposited
    /// @param depositData bytes data that is sent to predicate and
    ///        child token contracts to handle deposit
    function depositFor(
        address user,
        address rootToken,
        bytes calldata depositData
    ) external;

    /// @notice Returns the token type a root token is mapped to
    /// @param rootToken Root token address
    /// @return tokenType keccak256 of the type name, zero when the token is not mapped
    function tokenToType(
        address rootToken
    ) external view returns (bytes32 tokenType);

    /// @notice Returns the predicate that locks tokens of a given type on deposit
    /// @param tokenType keccak256 of the type name
    /// @return predicate Predicate address, zero when no predicate is registered
    function typeToPredicate(
        bytes32 tokenType
    ) external view returns (address predicate);
}
