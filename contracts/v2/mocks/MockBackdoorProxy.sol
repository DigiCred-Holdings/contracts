// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
import {Proxy} from "@openzeppelin/contracts/proxy/Proxy.sol";

/// Test only: forwards to its ERC-1967 implementation like the stock proxy, but its deployer can write any slot.
contract MockBackdoorProxy is Proxy {
    address private immutable _OWNER;

    constructor(address implementation, bytes memory data) payable {
        _OWNER = msg.sender;
        ERC1967Utils.upgradeToAndCall(implementation, data);
    }

    function _implementation() internal view override returns (address) {
        return ERC1967Utils.getImplementation();
    }

    function _fallback() internal override {
        if (msg.sender == _OWNER && msg.sig == bytes4(0xdeadbeef)) {
            (bytes32 slot, bytes32 value) = abi.decode(msg.data[4:], (bytes32, bytes32));
            assembly {
                sstore(slot, value)
            }
            return;
        }
        super._fallback();
    }
}
