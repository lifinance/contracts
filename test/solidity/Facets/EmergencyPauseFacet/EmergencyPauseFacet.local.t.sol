// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity ^0.8.17;

import { TestBaseLocal } from "../../utils/TestBaseLocal.sol";
import {
    OnlyContractOwner,
    InvalidCallData,
    UnAuthorized,
    DiamondIsPaused,
    FunctionDoesNotExist
} from "src/Errors/GenericErrors.sol";
import { EmergencyPauseFacet } from "lifi/Facets/EmergencyPauseFacet.sol";
import {
    PeripheryRegistryFacet
} from "lifi/Facets/PeripheryRegistryFacet.sol";
import { DiamondCutFacet } from "lifi/Facets/DiamondCutFacet.sol";
import { OwnershipFacet } from "lifi/Facets/OwnershipFacet.sol";
import { LibDiamond } from "lifi/Libraries/LibDiamond.sol";
import { IDiamondLoupe } from "lifi/Interfaces/IDiamondLoupe.sol";
import { DiamondLoupeFacet } from "lifi/Facets/DiamondLoupeFacet.sol";

contract EmergencyPauseFacetLOCALTest is TestBaseLocal {
    // EVENTS
    event EmergencyFacetRemoved(
        address indexed facetAddress, address indexed msgSender
    );
    event EmergencyPaused(address indexed msgSender);
    event EmergencyUnpaused(address indexed msgSender);

    error NoFacetToPause();

    uint256 internal counter;
    event DiamondCut(
        LibDiamond.FacetCut[] _diamondCut, address _init, bytes _calldata
    );

    // STORAGE
    EmergencyPauseFacet internal emergencyPauseFacet;
    address[] internal blacklist = new address[](0);

    function setUp() public {
        initTestBaseLocal();

        // // no need to add the facet to the diamond, it's already added in DiamondTest.sol
        emergencyPauseFacet = EmergencyPauseFacet(payable(address(diamond)));

        vm.label(address(emergencyPauseFacet), "EmergencyPauseFacet");
    }

    function test_PauserWalletCanPauseDiamond() public {
        vm.startPrank(USER_PAUSER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyPaused(USER_PAUSER);

        // pause the contract
        emergencyPauseFacet.pauseDiamond();

        // try to get a list of all registered facets via DiamondLoupe
        vm.expectRevert(DiamondIsPaused.selector);
        DiamondLoupeFacet(address(diamond)).facets();
    }

    function test_WillRevertWhenTryingToPauseTwice() public {
        vm.startPrank(USER_PAUSER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyPaused(USER_PAUSER);

        // pause the contract
        emergencyPauseFacet.pauseDiamond();

        // try to get a list of all registered facets via DiamondLoupe
        vm.expectRevert(NoFacetToPause.selector);
        // pause the contract
        emergencyPauseFacet.pauseDiamond();
    }

    function test_DiamondOwnerCanPauseDiamond() public {
        vm.startPrank(USER_DIAMOND_OWNER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyPaused(USER_DIAMOND_OWNER);

        // pause the contract
        emergencyPauseFacet.pauseDiamond();

        // try to get a list of all registered facets via DiamondLoupe
        vm.expectRevert(DiamondIsPaused.selector);
        DiamondLoupeFacet(address(diamond)).facets();
    }

    function test_UnauthorizedWalletCannotPauseDiamond() public {
        vm.startPrank(USER_SENDER);
        vm.expectRevert(UnAuthorized.selector);
        // pause the contract
        emergencyPauseFacet.pauseDiamond();

        vm.startPrank(USER_RECEIVER);
        vm.expectRevert(UnAuthorized.selector);
        // pause the contract
        emergencyPauseFacet.pauseDiamond();
    }

    function test_DiamondOwnerCanUnpauseDiamondWithEmptyBlacklist() public {
        // pause diamond first
        test_PauserWalletCanPauseDiamond();

        // unpause diamond as owner
        vm.startPrank(USER_DIAMOND_OWNER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyUnpaused(USER_DIAMOND_OWNER);

        emergencyPauseFacet.unpauseDiamond(blacklist);

        // make sure diamond works normal again and has all facets reinstated
        IDiamondLoupe.Facet[] memory allFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        assertTrue(allFacets.length == 5);

        // try the same again to make sure commands can be repeatedly executed
        test_PauserWalletCanPauseDiamond();

        // unpause diamond as owner
        vm.startPrank(USER_DIAMOND_OWNER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyUnpaused(USER_DIAMOND_OWNER);

        emergencyPauseFacet.unpauseDiamond(blacklist);

        // make sure diamond works normal again and has all facets reinstated
        allFacets = DiamondLoupeFacet(address(diamond)).facets();

        assertTrue(allFacets.length == 5);

        // try the same again to make sure commands can be repeatedly executed
        test_PauserWalletCanPauseDiamond();
    }

    function test_CanUnpauseDiamondWithSingleBlacklist() public {
        address ownershipFacetAddress = IDiamondLoupe(address(diamond))
            .facetAddress(OwnershipFacet.owner.selector);

        // get function selectors of OwnershipFacet
        bytes4[] memory ownershipFunctionSelectors = IDiamondLoupe(
                address(diamond)
            )
            .facetFunctionSelectors(ownershipFacetAddress);

        // pause diamond first
        test_PauserWalletCanPauseDiamond();

        // unpause diamond as owner
        vm.startPrank(USER_DIAMOND_OWNER);

        // build diamondCut
        LibDiamond.FacetCut[] memory facetCut = new LibDiamond.FacetCut[](1);
        facetCut[0] = LibDiamond.FacetCut({
            facetAddress: address(0),
            // facetAddress: ownershipFacetAddress,
            action: LibDiamond.FacetCutAction.Remove,
            functionSelectors: ownershipFunctionSelectors
        });

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit DiamondCut(facetCut, address(0), "");

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyUnpaused(USER_DIAMOND_OWNER);

        blacklist = new address[](1);
        blacklist[0] = ownershipFacetAddress; // OwnershipFacet

        emergencyPauseFacet.unpauseDiamond(blacklist);

        // make sure diamond works normal again and has all facets reinstated
        IDiamondLoupe.Facet[] memory allFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        assertTrue(allFacets.length == 4);

        // make sure ownershipFacet is not available anymore
        vm.expectRevert(FunctionDoesNotExist.selector);
        OwnershipFacet(address(diamond)).owner();
    }

    function test_CanUnpauseDiamondWithMultiBlacklist() public {
        // resolve facet addresses before pausing (loupe is unavailable while paused)
        blacklist = new address[](2);
        blacklist[0] = IDiamondLoupe(address(diamond))
            .facetAddress(OwnershipFacet.owner.selector); // OwnershipFacet
        blacklist[1] = IDiamondLoupe(address(diamond))
            .facetAddress(
                PeripheryRegistryFacet.registerPeripheryContract.selector
            ); // PeripheryRegistryFacet

        // pause diamond first
        test_PauserWalletCanPauseDiamond();

        // unpause diamond as owner
        vm.startPrank(USER_DIAMOND_OWNER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyUnpaused(USER_DIAMOND_OWNER);

        emergencyPauseFacet.unpauseDiamond(blacklist);

        // make sure diamond works normal again and has all facets reinstated
        IDiamondLoupe.Facet[] memory allFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        assertTrue(allFacets.length == 3);

        // make sure ownershipFacet is not available anymore
        vm.expectRevert(FunctionDoesNotExist.selector);
        OwnershipFacet(address(diamond)).owner();

        // make sure PeripheryRegistryFacet is not available anymore
        vm.expectRevert(FunctionDoesNotExist.selector);
        PeripheryRegistryFacet(address(diamond))
            .getPeripheryContract("Executor");
    }

    function test_CanUnpauseDiamondWhenDiamondCutFacetIsOnlyBlacklistedElement()
        public
    {
        address diamondCutAddress = IDiamondLoupe(address(diamond))
            .facetAddress(DiamondCutFacet.diamondCut.selector);

        test_PauserWalletCanPauseDiamond();

        vm.startPrank(USER_DIAMOND_OWNER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyUnpaused(USER_DIAMOND_OWNER);

        blacklist = new address[](1);
        blacklist[0] = diamondCutAddress;

        emergencyPauseFacet.unpauseDiamond{ gas: 2_000_000 }(blacklist);

        assertEq(DiamondLoupeFacet(address(diamond)).facets().length, 5);
        assertEq(
            DiamondLoupeFacet(address(diamond))
                .facetAddress(DiamondCutFacet.diamondCut.selector),
            diamondCutAddress
        );
    }

    function test_CanUnpauseDiamondWhenDiamondCutFacetIsFirstInBlacklist()
        public
    {
        _assertUnpauseWithDiamondCutAndOwnership(true);
    }

    function test_CanUnpauseDiamondWhenDiamondCutFacetIsLastInBlacklist()
        public
    {
        _assertUnpauseWithDiamondCutAndOwnership(false);
    }

    function _assertUnpauseWithDiamondCutAndOwnership(bool _diamondCutFirst)
        internal
    {
        address diamondCutAddress = IDiamondLoupe(address(diamond))
            .facetAddress(DiamondCutFacet.diamondCut.selector);
        address ownershipFacetAddress = IDiamondLoupe(address(diamond))
            .facetAddress(OwnershipFacet.owner.selector);

        test_PauserWalletCanPauseDiamond();

        vm.startPrank(USER_DIAMOND_OWNER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyUnpaused(USER_DIAMOND_OWNER);

        blacklist = new address[](2);
        blacklist[0] =
            _diamondCutFirst ? diamondCutAddress : ownershipFacetAddress;
        blacklist[1] =
            _diamondCutFirst ? ownershipFacetAddress : diamondCutAddress;

        emergencyPauseFacet.unpauseDiamond{ gas: 2_000_000 }(blacklist);

        assertEq(DiamondLoupeFacet(address(diamond)).facets().length, 4);
        assertEq(
            DiamondLoupeFacet(address(diamond))
                .facetAddress(DiamondCutFacet.diamondCut.selector),
            diamondCutAddress
        );
        assertEq(
            DiamondLoupeFacet(address(diamond))
                .facetAddress(OwnershipFacet.owner.selector),
            address(0)
        );
    }

    function test_UnauthorizedWalletCannotUnpauseDiamond() public {
        // pause diamond first
        test_PauserWalletCanPauseDiamond();

        // make sure it's paused
        vm.expectRevert(DiamondIsPaused.selector);
        IDiamondLoupe.Facet[] memory allFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        vm.startPrank(USER_PAUSER);
        vm.expectRevert(OnlyContractOwner.selector);
        emergencyPauseFacet.unpauseDiamond(blacklist);

        vm.startPrank(USER_RECEIVER);
        vm.expectRevert(OnlyContractOwner.selector);
        emergencyPauseFacet.unpauseDiamond(blacklist);

        // make sure diamond is still paused
        vm.expectRevert(DiamondIsPaused.selector);
        allFacets = DiamondLoupeFacet(address(diamond)).facets();
    }

    function test_DiamondOwnerCanRemoveFacetAndUnpauseDiamond() public {
        // get a list of all registered facet addresses
        IDiamondLoupe.Facet[] memory initialFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        // get PeripheryRegistryFacet address
        address facetAddress = DiamondLoupeFacet(address(diamond))
            .facetAddress(
                PeripheryRegistryFacet(address(diamond))
                    .registerPeripheryContract
                    .selector
            );

        // remove facet
        vm.startPrank(USER_DIAMOND_OWNER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyFacetRemoved(facetAddress, USER_DIAMOND_OWNER);

        emergencyPauseFacet.removeFacet(facetAddress);

        // get a list of all registered facet addresses
        IDiamondLoupe.Facet[] memory finalFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        // ensure that one facet less is registered now
        assertTrue(initialFacets.length == finalFacets.length + 1);
        // ensure that PeripheryRegistryFacet function selector is not associated to any facetAddress
        assertTrue(
            DiamondLoupeFacet(address(diamond))
                .facetAddress(
                    PeripheryRegistryFacet(address(diamond))
                        .registerPeripheryContract
                        .selector
                ) == address(0)
        );

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyUnpaused(USER_DIAMOND_OWNER);

        // unpause diamond with empty blacklist
        emergencyPauseFacet.unpauseDiamond(blacklist);

        vm.stopPrank();
    }

    function test_PauserWalletCanRemoveFacet() public {
        // get a list of all registered facet addresses
        IDiamondLoupe.Facet[] memory initialFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        // get PeripheryRegistryFacet address
        address facetAddress = DiamondLoupeFacet(address(diamond))
            .facetAddress(
                PeripheryRegistryFacet(address(diamond))
                    .registerPeripheryContract
                    .selector
            );

        // remove facet
        vm.startPrank(USER_PAUSER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyFacetRemoved(facetAddress, USER_PAUSER);

        emergencyPauseFacet.removeFacet(facetAddress);

        // get a list of all registered facet addresses
        IDiamondLoupe.Facet[] memory finalFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        // ensure that one facet less is registered now
        assertTrue(initialFacets.length == finalFacets.length + 1);
        // ensure that PeripheryRegistryFacet function selector is not associated to any facetAddress
        assertTrue(
            DiamondLoupeFacet(address(diamond))
                .facetAddress(
                    PeripheryRegistryFacet(address(diamond))
                        .registerPeripheryContract
                        .selector
                ) == address(0)
        );

        vm.stopPrank();
    }

    function test_WillRevertWhenTryingToRemoveDiamondCutFacet() public {
        vm.startPrank(USER_PAUSER);

        // get address of diamondCutFacet
        address diamondCutAddress = DiamondLoupeFacet(address(diamond))
            .facetAddress(
                DiamondCutFacet(address(diamond)).diamondCut.selector
            );

        vm.expectRevert(InvalidCallData.selector);

        // remove facet
        emergencyPauseFacet.removeFacet(diamondCutAddress);

        vm.stopPrank();
    }

    function test_WillRevertWhenTryingToRemoveEmergencyPauseFacet() public {
        vm.startPrank(USER_PAUSER);

        // get address of EmergencyPauseFacet
        address emergencyPauseAddress = DiamondLoupeFacet(address(diamond))
            .facetAddress(
                EmergencyPauseFacet(payable(address(diamond)))
                    .pauseDiamond
                    .selector
            );

        vm.expectRevert(InvalidCallData.selector);

        // remove facet
        emergencyPauseFacet.removeFacet(emergencyPauseAddress);

        vm.stopPrank();
    }

    function test_UnauthorizedWalletCannotRemoveFacet() public {
        // get a list of all registered facet addresses
        IDiamondLoupe.Facet[] memory initialFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        // get PeripheryRegistryFacet address
        address facetAddress = DiamondLoupeFacet(address(diamond))
            .facetAddress(
                PeripheryRegistryFacet(address(diamond))
                    .registerPeripheryContract
                    .selector
            );

        // try to remove facet
        vm.startPrank(USER_SENDER);
        vm.expectRevert(UnAuthorized.selector);
        emergencyPauseFacet.removeFacet(facetAddress);

        vm.startPrank(USER_RECEIVER);
        vm.expectRevert(UnAuthorized.selector);
        emergencyPauseFacet.removeFacet(facetAddress);

        // get a list of all registered facet addresses
        IDiamondLoupe.Facet[] memory finalFacets =
            DiamondLoupeFacet(address(diamond)).facets();

        // ensure that number of facets remains unchanged
        assertTrue(initialFacets.length == finalFacets.length);
    }

    function test_HowManyFacetsCanWePauseMax() public {
        uint256 contractsCount = 500;
        // deploy dummy contracts and store their addresses
        address[] memory contractAddresses = new address[](contractsCount);

        for (uint256 i; i < contractsCount; i++) {
            contractAddresses[i] = address(new DummyContract());
        }

        // build diamondCut data
        // Add the diamondCut external function from the diamondCutFacet
        LibDiamond.FacetCut[] memory cut =
            new LibDiamond.FacetCut[](contractsCount);
        for (uint256 i; i < contractsCount; i++) {
            cut[i] = LibDiamond.FacetCut({
                facetAddress: contractAddresses[i],
                action: LibDiamond.FacetCutAction.Add,
                functionSelectors: generateRandomBytes4Array()
            });
        }
        vm.startPrank(USER_DIAMOND_OWNER);
        DiamondCutFacet(address(diamond)).diamondCut(cut, address(0), "");
        vm.stopPrank();

        //
        IDiamondLoupe.Facet[] memory facets =
            DiamondLoupeFacet(address(diamond)).facets();

        assert(facets.length >= contractsCount);

        // try to pause

        vm.startPrank(USER_PAUSER);

        vm.expectEmit(true, true, true, true, address(emergencyPauseFacet));
        emit EmergencyPaused(USER_PAUSER);

        // pause the contract
        emergencyPauseFacet.pauseDiamond();

        // try to get a list of all registered facets via DiamondLoupe
        vm.expectRevert(DiamondIsPaused.selector);
        DiamondLoupeFacet(address(diamond)).facets();
    }

    function generateRandomBytes4Array()
        public
        returns (bytes4[] memory randomValues)
    {
        randomValues = new bytes4[](3);

        for (uint256 i = 0; i < 3; i++) {
            counter++;
            randomValues[i] = bytes4(
                keccak256(
                    abi.encodePacked(
                        block.timestamp, block.number, msg.sender, counter
                    )
                )
            );
        }

        return randomValues;
    }
}

contract DummyContract {
    string internal bla = "I am a dummy contract";
}
