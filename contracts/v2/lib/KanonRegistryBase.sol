// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

/// Roles: DEFAULT_ADMIN, UPGRADER and CONFIG go to the Kanon timelock, GOVERNANCE to the VDR timelock,
/// PAUSER to the emergency pauser. See docs/v2/ASSUMPTIONS.md.
abstract contract KanonRegistryBase is Initializable, UUPSUpgradeable, AccessControlUpgradeable, PausableUpgradeable {
    bytes32 public constant UPGRADER_ROLE = keccak256("kanon.v2.UPGRADER_ROLE");
    bytes32 public constant CONFIG_ROLE = keccak256("kanon.v2.CONFIG_ROLE");
    bytes32 public constant GOVERNANCE_ROLE = keccak256("kanon.v2.GOVERNANCE_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("kanon.v2.PAUSER_ROLE");

    struct Roles {
        address admin;
        address upgrader;
        address config;
        address governance;
        address pauser;
    }

    error ZeroRoleHolder();

    // solhint-disable-next-line func-name-mixedcase
    function __KanonRegistryBase_init(Roles memory roles) internal onlyInitializing {
        if (
            roles.admin == address(0) || roles.upgrader == address(0) || roles.config == address(0)
                || roles.governance == address(0) || roles.pauser == address(0)
        ) revert ZeroRoleHolder();
        __AccessControl_init();
        __Pausable_init();
        _grantRole(DEFAULT_ADMIN_ROLE, roles.admin);
        _grantRole(UPGRADER_ROLE, roles.upgrader);
        _grantRole(CONFIG_ROLE, roles.config);
        _grantRole(GOVERNANCE_ROLE, roles.governance);
        _grantRole(PAUSER_ROLE, roles.pauser);
    }

    function version() external pure virtual returns (string memory) {
        return "2.0.0";
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
}
