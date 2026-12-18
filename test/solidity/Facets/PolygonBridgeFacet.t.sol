// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity ^0.8.17;

import { TestBaseFacet } from "../utils/TestBaseFacet.sol";
import { PolygonBridgeFacet } from "lifi/Facets/PolygonBridgeFacet.sol";
import { IRootChainManager } from "lifi/Interfaces/IRootChainManager.sol";
import { NullAddrIsNotAValidSpender } from "lifi/Errors/GenericErrors.sol";
import { ERC20 } from "solmate/tokens/ERC20.sol";
import { TestToken } from "../utils/TestToken.sol";
import {
    TestWhitelistManagerBase
} from "../utils/TestWhitelistManagerBase.sol";

/// @notice Admin surface of the live RootChainManager, used to change predicate routing on the fork
interface IRootChainManagerAdmin {
    function registerPredicate(bytes32 tokenType, address predicateAddress)
        external;

    function getRoleMember(bytes32 role, uint256 index)
        external
        view
        returns (address);
}

// Stub PolygonBridgeFacet Contract
contract TestPolygonBridgeFacet is
    PolygonBridgeFacet,
    TestWhitelistManagerBase
{
    constructor(IRootChainManager _rootChainManager)
        PolygonBridgeFacet(_rootChainManager)
    { }
}

contract PolygonBridgeFacetTest is TestBaseFacet {
    // These values are for Mainnet
    address internal constant ROOT_CHAIN_MANAGER =
        0xA0c68C638235ee32657e8f720a23ceC1bFc77C77;
    address internal constant ERC20_PREDICATE =
        0x40ec5B33f54e0E8A33A975908C5BA1c14e5BbbDf;
    address internal constant MINTABLE_ERC20_PREDICATE =
        0x9923263fA127b3d1484cFD649df8f1831c2A74e4;
    // GFARM2, mapped to the MintableERC20 token type
    address internal constant ADDRESS_MINTABLE_ERC20_TOKEN =
        0x831091dA075665168E01898c6DAC004A867f1e1B;

    bytes32 internal constant ERC20_TOKEN_TYPE = keccak256("ERC20");
    bytes32 internal constant MINTABLE_ERC20_TOKEN_TYPE =
        keccak256("MintableERC20");

    // -----

    TestPolygonBridgeFacet internal polygonBridgeFacet;
    IRootChainManager internal rootChainManager =
        IRootChainManager(ROOT_CHAIN_MANAGER);

    function setUp() public {
        initTestBase();

        assertEq(
            rootChainManager.typeToPredicate(
                rootChainManager.tokenToType(ADDRESS_USDC)
            ),
            ERC20_PREDICATE
        );
        assertEq(
            rootChainManager.tokenToType(ADDRESS_MINTABLE_ERC20_TOKEN),
            MINTABLE_ERC20_TOKEN_TYPE
        );
        assertEq(
            rootChainManager.typeToPredicate(MINTABLE_ERC20_TOKEN_TYPE),
            MINTABLE_ERC20_PREDICATE
        );
        polygonBridgeFacet = new TestPolygonBridgeFacet(rootChainManager);

        bytes4[] memory functionSelectors = new bytes4[](4);
        functionSelectors[0] =
        polygonBridgeFacet.startBridgeTokensViaPolygonBridge.selector;
        functionSelectors[1] =
        polygonBridgeFacet.swapAndStartBridgeTokensViaPolygonBridge.selector;
        functionSelectors[2] =
        polygonBridgeFacet.addAllowedContractSelector.selector;
        functionSelectors[3] =
        polygonBridgeFacet.removeAllowedContractSelector.selector;

        addFacet(diamond, address(polygonBridgeFacet), functionSelectors);

        polygonBridgeFacet = TestPolygonBridgeFacet(address(diamond));

        polygonBridgeFacet.addAllowedContractSelector(
            address(uniswap), uniswap.swapExactTokensForTokens.selector
        );
        polygonBridgeFacet.addAllowedContractSelector(
            address(uniswap), uniswap.swapTokensForExactETH.selector
        );

        setFacetAddressInTestBase(
            address(polygonBridgeFacet), "PolygonBridgeFacet"
        );

        vm.label(ROOT_CHAIN_MANAGER, "RootChainManager");
        vm.label(ERC20_PREDICATE, "ERC20Predicate");
        vm.label(MINTABLE_ERC20_PREDICATE, "MintableERC20Predicate");
        vm.label(ADDRESS_MINTABLE_ERC20_TOKEN, "GFARM2");

        bridgeData.bridge = "polygon";
    }

    function initiateBridgeTxWithFacet(bool isNative) internal override {
        if (isNative) {
            polygonBridgeFacet.startBridgeTokensViaPolygonBridge{
                value: bridgeData.minAmount
            }(
                bridgeData
            );
        } else {
            polygonBridgeFacet.startBridgeTokensViaPolygonBridge(bridgeData);
        }
    }

    function initiateSwapAndBridgeTxWithFacet(bool isNative)
        internal
        override
    {
        if (isNative) {
            polygonBridgeFacet.swapAndStartBridgeTokensViaPolygonBridge{
                value: swapData[0].fromAmount
            }(
                bridgeData, swapData
            );
        } else {
            polygonBridgeFacet.swapAndStartBridgeTokensViaPolygonBridge(
                bridgeData, swapData
            );
        }
    }

    function test_ERC20DepositIsLockedInResolvedPredicate() public {
        uint256 predicateBalanceBefore = usdc.balanceOf(ERC20_PREDICATE);

        vm.startPrank(USER_SENDER);

        usdc.approve(address(polygonBridgeFacet), bridgeData.minAmount);

        initiateBridgeTxWithFacet(false);

        vm.stopPrank();

        assertEq(
            usdc.balanceOf(ERC20_PREDICATE),
            predicateBalanceBefore + bridgeData.minAmount
        );
        assertEq(usdc.balanceOf(address(polygonBridgeFacet)), 0);
        assertEq(
            usdc.allowance(address(polygonBridgeFacet), ERC20_PREDICATE), 0
        );
    }

    function test_DepositClearsLegacyMaxAllowanceToPredicate() public {
        vm.prank(address(polygonBridgeFacet));
        usdc.approve(ERC20_PREDICATE, type(uint256).max);

        vm.startPrank(USER_SENDER);

        usdc.approve(address(polygonBridgeFacet), bridgeData.minAmount);

        initiateBridgeTxWithFacet(false);

        vm.stopPrank();

        assertEq(
            usdc.allowance(address(polygonBridgeFacet), ERC20_PREDICATE), 0
        );
    }

    function test_DepositFollowsPredicateChangedByBridgeGovernance() public {
        address bridgeAdmin = IRootChainManagerAdmin(ROOT_CHAIN_MANAGER)
            .getRoleMember(bytes32(0), 0);

        vm.prank(bridgeAdmin);
        IRootChainManagerAdmin(ROOT_CHAIN_MANAGER)
            .registerPredicate(ERC20_TOKEN_TYPE, MINTABLE_ERC20_PREDICATE);

        uint256 newPredicateBalanceBefore =
            usdc.balanceOf(MINTABLE_ERC20_PREDICATE);
        uint256 oldPredicateBalanceBefore = usdc.balanceOf(ERC20_PREDICATE);

        vm.startPrank(USER_SENDER);

        usdc.approve(address(polygonBridgeFacet), bridgeData.minAmount);

        vm.expectEmit(true, true, true, true, address(polygonBridgeFacet));
        emit LiFiTransferStarted(bridgeData);

        initiateBridgeTxWithFacet(false);

        vm.stopPrank();

        assertEq(
            usdc.balanceOf(MINTABLE_ERC20_PREDICATE),
            newPredicateBalanceBefore + bridgeData.minAmount
        );
        assertEq(usdc.balanceOf(ERC20_PREDICATE), oldPredicateBalanceBefore);
        assertEq(
            usdc.allowance(
                address(polygonBridgeFacet), MINTABLE_ERC20_PREDICATE
            ),
            0
        );
    }

    function test_CanBridgeMintableERC20TypeToken() public {
        ERC20 token = ERC20(ADDRESS_MINTABLE_ERC20_TOKEN);
        uint256 amount = 100 * 10 ** token.decimals();
        deal(ADDRESS_MINTABLE_ERC20_TOKEN, USER_SENDER, amount);
        uint256 predicateBalanceBefore =
            token.balanceOf(MINTABLE_ERC20_PREDICATE);

        bridgeData.sendingAssetId = ADDRESS_MINTABLE_ERC20_TOKEN;
        bridgeData.minAmount = amount;

        vm.startPrank(USER_SENDER);

        token.approve(address(polygonBridgeFacet), amount);

        vm.expectEmit(true, true, true, true, address(polygonBridgeFacet));
        emit LiFiTransferStarted(bridgeData);

        initiateBridgeTxWithFacet(false);

        vm.stopPrank();

        assertEq(
            token.balanceOf(MINTABLE_ERC20_PREDICATE),
            predicateBalanceBefore + amount
        );
        assertEq(token.balanceOf(USER_SENDER), 0);
    }

    function testRevert_UnmappedToken() public {
        TestToken token = new TestToken("Unmapped", "UNMAPPED", 18);
        uint256 amount = 100 ether;
        token.mint(USER_SENDER, amount);

        assertEq(rootChainManager.tokenToType(address(token)), 0);

        bridgeData.sendingAssetId = address(token);
        bridgeData.minAmount = amount;

        vm.startPrank(USER_SENDER);

        token.approve(address(polygonBridgeFacet), amount);

        vm.expectRevert(NullAddrIsNotAValidSpender.selector);

        initiateBridgeTxWithFacet(false);

        vm.stopPrank();

        assertEq(token.balanceOf(USER_SENDER), amount);
    }
}
