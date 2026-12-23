// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";
import {IKanonResolverRegistry} from "../interfaces/IKanonResolverRegistry.sol";
import {IKanonVdrInfo} from "../interfaces/IKanonVdrInfo.sol";
import {KanonVdrName} from "../lib/KanonVdrName.sol";

contract KanonResolverRegistry is
    Initializable,
    UUPSUpgradeable,
    AccessControlUpgradeable,
    PausableUpgradeable,
    IKanonResolverRegistry
{
    bytes32 public constant UPGRADER_ROLE = keccak256("kanon.v2.UPGRADER_ROLE");
    bytes32 public constant REGISTRAR_ROLE = keccak256("kanon.v2.REGISTRAR_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("kanon.v2.PAUSER_ROLE");

    uint256 public constant MAX_METADATA_URI_LENGTH = 512;

    error ZeroRoleHolder();

    /// @custom:storage-location erc7201:kanon.v2.KanonResolverRegistry
    struct ResolverStorage {
        mapping(bytes32 nameHash => Vdr) vdrs;
        string[] names;
        mapping(address account => bytes32 nameHash) claimedBy;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.v2.KanonResolverRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0xc5eb44e19f1395f2ec33072f26cdd324316423525bc324ccfd1357b50aecc800;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address admin, address registrar, address upgrader, address pauser) external initializer {
        if (admin == address(0) || registrar == address(0) || upgrader == address(0) || pauser == address(0)) {
            revert ZeroRoleHolder();
        }
        __AccessControl_init();
        __Pausable_init();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(REGISTRAR_ROLE, registrar);
        _grantRole(UPGRADER_ROLE, upgrader);
        _grantRole(PAUSER_ROLE, pauser);
    }

    function version() external pure returns (string memory) {
        return "2.0.0";
    }

    function registerVdr(string calldata name, address info, string calldata metadataURI)
        external
        onlyRole(REGISTRAR_ROLE)
        whenNotPaused
    {
        if (!KanonVdrName.isValid(name)) revert InvalidVdrName(name);
        if (KanonVdrName.isReserved(name)) revert ReservedVdrName(name);
        ResolverStorage storage $ = _storage();
        bytes32 nameHash = keccak256(bytes(name));
        if ($.vdrs[nameHash].info != address(0)) revert VdrExists(name);
        if (info == address(0)) revert ZeroInfo();
        _requireMetadataURI(metadataURI);
        string memory reported = IKanonVdrInfo(info).vdrName();
        if (keccak256(bytes(reported)) != nameHash) revert InfoNameMismatch(name, reported);
        _claimContractSet($, info, nameHash);

        uint64 nowTs = uint64(block.timestamp);
        $.vdrs[nameHash] =
            Vdr({info: info, active: true, registeredAt: nowTs, changedAt: nowTs, metadataURI: metadataURI});
        $.names.push(name);
        emit VdrRegistered(nameHash, name, info, metadataURI);
    }

    function setActive(string calldata name, bool active) external onlyRole(REGISTRAR_ROLE) whenNotPaused {
        (Vdr storage vdr, bytes32 nameHash) = _existing(name);
        vdr.active = active;
        vdr.changedAt = uint64(block.timestamp);
        emit VdrActiveSet(nameHash, name, active);
    }

    function setMetadataURI(string calldata name, string calldata metadataURI)
        external
        onlyRole(REGISTRAR_ROLE)
        whenNotPaused
    {
        _requireMetadataURI(metadataURI);
        (Vdr storage vdr, bytes32 nameHash) = _existing(name);
        vdr.metadataURI = metadataURI;
        vdr.changedAt = uint64(block.timestamp);
        emit VdrMetadataSet(nameHash, name, metadataURI);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function getVdr(string calldata name) external view returns (Vdr memory) {
        (Vdr storage vdr,) = _existing(name);
        return vdr;
    }

    function exists(string calldata name) external view returns (bool) {
        return _storage().vdrs[keccak256(bytes(name))].info != address(0);
    }

    function isActive(string calldata name) external view returns (bool) {
        return _storage().vdrs[keccak256(bytes(name))].active;
    }

    function infoOf(string calldata name) external view returns (address) {
        (Vdr storage vdr,) = _existing(name);
        return vdr.info;
    }

    function claimedBy(address account) external view returns (bytes32) {
        return _storage().claimedBy[account];
    }

    function vdrCount() external view returns (uint256) {
        return _storage().names.length;
    }

    function nameAt(uint256 index) external view returns (string memory) {
        string[] storage names = _storage().names;
        if (index >= names.length) revert IndexOutOfRange(index, names.length);
        return names[index];
    }

    function isValidName(string calldata name) external pure returns (bool) {
        return KanonVdrName.isValid(name);
    }

    function isReservedName(string calldata name) external pure returns (bool) {
        return KanonVdrName.isReserved(name);
    }

    function _existing(string calldata name) private view returns (Vdr storage vdr, bytes32 nameHash) {
        nameHash = keccak256(bytes(name));
        vdr = _storage().vdrs[nameHash];
        if (vdr.info == address(0)) revert VdrNotFound(name);
    }

    /// Info can repoint its registries later through Kanon CONFIG, which this can't see, so members still re-run
    /// verify-vdr before voting on setRegistries or setGovernance.
    function _claimContractSet(ResolverStorage storage $, address info, bytes32 nameHash) private {
        IKanonVdrInfo.Registries memory r = IKanonVdrInfo(info).registries();
        IKanonVdrInfo.Governance memory g = IKanonVdrInfo(info).governance();
        address[9] memory set = [
            info,
            r.orgRegistry,
            r.didRegistry,
            r.schemaRegistry,
            r.credDefRegistry,
            r.revocationRegistry,
            g.governor,
            g.timelock,
            g.membership
        ];
        for (uint256 i = 0; i < set.length; ++i) {
            bytes32 owner = $.claimedBy[set[i]];
            if (owner != bytes32(0) && owner != nameHash) revert ContractClaimed(set[i], owner);
            $.claimedBy[set[i]] = nameHash;
        }
    }

    function _requireMetadataURI(string calldata metadataURI) private pure {
        if (bytes(metadataURI).length > MAX_METADATA_URI_LENGTH) revert InvalidMetadataURI();
    }

    function _storage() private pure returns (ResolverStorage storage $) {
        assembly {
            $.slot := STORAGE_SLOT
        }
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
}
