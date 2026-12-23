// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonRevocationRegistry} from "../registries/KanonRevocationRegistry.sol";

/// The revocation registry as it behaves on a chain outside the dev chain list.
contract MockProductionChainRevocationRegistry is KanonRevocationRegistry {
    function _devChain() internal pure override returns (bool) {
        return false;
    }
}
