// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import {ISchemaCredDefOracle} from "../interfaces/ISchemaCredDefOracle.sol";
import {ISchemaRegistry} from "../interfaces/ISchemaRegistry.sol";
import {IOrganizationRegistry} from "../interfaces/IOrganizationRegistry.sol";

interface ICredDefRegistryRefs {
    function schemaRegistry() external view returns (ISchemaRegistry);
    function orgRegistry() external view returns (IOrganizationRegistry);
}

/// @title SchemaCredDefOracle
/// @notice Per-schema allowlist of the orgs a schema owner authorizes to register
///         credential definitions against that schema. The schema's own org is
///         always allowed. Schema + org registries are read from the wired
///         cred-def registry, so this oracle and the registry it serves always
///         resolve ownership/membership against the same registries.
contract SchemaCredDefOracle is
    Initializable,
    UUPSUpgradeable,
    AccessControlUpgradeable,
    PausableUpgradeable,
    ISchemaCredDefOracle
{
    bytes32 public constant PAUSER_ROLE = keccak256("kanon.PAUSER_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("kanon.UPGRADER_ROLE");
    bytes32 public constant CONFIG_ROLE = keccak256("kanon.CONFIG_ROLE");

    /// @custom:storage-location erc7201:kanon.SchemaCredDefOracle
    struct OracleStorage {
        mapping(bytes32 => mapping(bytes32 => WriterEntry)) writers;
        ICredDefRegistryRefs credDefRegistry;
        uint256[48] __gap;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.SchemaCredDefOracle")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant ORACLE_STORAGE_SLOT =
        0xed7364c0aa9af321277b2f344cad1017e94ef56d3e9c49ef6b2a15848b5a5500;

    function _oStorage() private pure returns (OracleStorage storage s) {
        bytes32 slot = ORACLE_STORAGE_SLOT;
        assembly {
            s.slot := slot
        }
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address rootAdmin, address credDefRegistry_) external initializer {
        require(rootAdmin != address(0) && credDefRegistry_ != address(0), "ZeroAddr");
        __AccessControl_init();
        __Pausable_init();
        _grantRole(DEFAULT_ADMIN_ROLE, rootAdmin);
        _grantRole(PAUSER_ROLE, rootAdmin);
        _grantRole(UPGRADER_ROLE, rootAdmin);
        _grantRole(CONFIG_ROLE, rootAdmin);
        _oStorage().credDefRegistry = ICredDefRegistryRefs(credDefRegistry_);
    }

    /// @inheritdoc ISchemaCredDefOracle
    function setWriter(bytes32 schemaId, bytes32 orgId, bool allowed) external override whenNotPaused {
        if (schemaId == bytes32(0)) revert ZeroSchemaId();
        if (orgId == bytes32(0)) revert ZeroOrg();

        OracleStorage storage s = _oStorage();
        ICredDefRegistryRefs cd = s.credDefRegistry;
        ISchemaRegistry.Schema memory sc = cd.schemaRegistry().getSchema(schemaId);

        if (!cd.orgRegistry().isAdmin(sc.issuerOrg, msg.sender)) {
            revert NotSchemaOwnerAdmin(schemaId, msg.sender);
        }
        if (orgId == sc.issuerOrg) revert CannotSetOwnerOrg(schemaId, orgId);

        s.writers[schemaId][orgId] = WriterEntry({allowed: allowed, updatedAt: uint64(block.timestamp)});
        emit WriterSet(schemaId, orgId, allowed, msg.sender);
    }

    /// @inheritdoc ISchemaCredDefOracle
    function isApprovedWriter(bytes32 schemaId, bytes32 orgId) external view override returns (bool) {
        return _oStorage().writers[schemaId][orgId].allowed;
    }

    /// @inheritdoc ISchemaCredDefOracle
    function canWrite(bytes32 schemaId, bytes32 orgId) external view override returns (bool) {
        OracleStorage storage s = _oStorage();
        if (orgId == s.credDefRegistry.schemaRegistry().getSchema(schemaId).issuerOrg) return true;
        return s.writers[schemaId][orgId].allowed;
    }

    /// @inheritdoc ISchemaCredDefOracle
    function getWriter(bytes32 schemaId, bytes32 orgId) external view override returns (WriterEntry memory) {
        return _oStorage().writers[schemaId][orgId];
    }

    function credDefRegistry() external view returns (ICredDefRegistryRefs) {
        return _oStorage().credDefRegistry;
    }

    function setCredDefRegistry(address newCredDefRegistry) external onlyRole(CONFIG_ROLE) {
        require(newCredDefRegistry != address(0), "ZeroAddr");
        _oStorage().credDefRegistry = ICredDefRegistryRefs(newCredDefRegistry);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
}
