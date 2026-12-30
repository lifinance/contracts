// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity ^0.8.17;

import { PolygonBridgeFacet } from "lifi/Facets/PolygonBridgeFacet.sol";
import { UpdateScriptBase } from "./utils/UpdateScriptBase.sol";

contract DeployScript is UpdateScriptBase {
    function getExcludes() internal view override returns (bytes4[] memory) {
        PolygonBridgeFacet polygonBridge;
        bytes4[] memory excludes = new bytes4[](1);
        excludes[0] = polygonBridge.ROOT_CHAIN_MANAGER.selector;

        return excludes;
    }

    function run()
        public
        returns (address[] memory facets, bytes memory cutData)
    {
        return update("PolygonBridgeFacet");
    }
}
