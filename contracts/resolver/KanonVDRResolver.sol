// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {Initializable} from "@openzeppelin/contracts-upgradeable/proxy/utils/Initializable.sol";
import {UUPSUpgradeable} from "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import {AccessControlUpgradeable} from "@openzeppelin/contracts-upgradeable/access/AccessControlUpgradeable.sol";
import {PausableUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/PausableUpgradeable.sol";

import {IKanonVDRResolver} from "../interfaces/IKanonVDRResolver.sol";
import {IKanonAddressBook} from "../interfaces/IKanonAddressBook.sol";
import {IDIDRegistry} from "../interfaces/IDIDRegistry.sol";
import {ISchemaRegistry} from "../interfaces/ISchemaRegistry.sol";
import {ICredentialDefinitionRegistry} from "../interfaces/ICredentialDefinitionRegistry.sol";
import {IOrganizationRegistry} from "../interfaces/IOrganizationRegistry.sol";

/// @title KanonVDRResolver
/// @notice Directory + resolution facade for kanon VDRs: governance maps a slug
///         to a VDR's address book; consumers resolve DIDs/schemas/cred-defs for
///         any VDR through one contract.
contract KanonVDRResolver is
    Initializable,
    UUPSUpgradeable,
    AccessControlUpgradeable,
    PausableUpgradeable,
    IKanonVDRResolver
{
    bytes32 public constant GOVERNANCE_ROLE = keccak256("kanon.GOVERNANCE_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("kanon.PAUSER_ROLE");
    bytes32 public constant UPGRADER_ROLE = keccak256("kanon.UPGRADER_ROLE");

    /// @custom:storage-location erc7201:kanon.KanonVDRResolver
    struct ResolverStorage {
        mapping(bytes32 => Vdr) vdrs;
        bytes32[] keys;
        uint256[47] __gap;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.KanonVDRResolver")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant RESOLVER_STORAGE_SLOT =
        0x55c73aa4e17f9fad0a135d87e028634a01d40e2031595cc2179fa79027b53d00;

    function _s() private pure returns (ResolverStorage storage s) {
        bytes32 slot = RESOLVER_STORAGE_SLOT;
        assembly {
            s.slot := slot
        }
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(address rootAdmin) external initializer {
        require(rootAdmin != address(0), "ZeroAddr");
        __AccessControl_init();
        __Pausable_init();
        _grantRole(DEFAULT_ADMIN_ROLE, rootAdmin);
        _grantRole(GOVERNANCE_ROLE, rootAdmin);
        _grantRole(PAUSER_ROLE, rootAdmin);
        _grantRole(UPGRADER_ROLE, rootAdmin);
    }

    /// @inheritdoc IKanonVDRResolver
    function registerVdr(
        string calldata slug,
        address addressBook,
        string calldata name,
        string calldata metadataURI
    ) external override onlyRole(GOVERNANCE_ROLE) whenNotPaused returns (bytes32 vdrKey) {
        if (bytes(slug).length == 0) revert EmptySlug();
        if (addressBook == address(0)) revert ZeroAddressBook();
        vdrKey = keccak256(bytes(slug));
        ResolverStorage storage s = _s();
        if (s.vdrs[vdrKey].registeredAt != 0) revert VdrExists(slug);
        s.vdrs[vdrKey] = Vdr({
            addressBook: addressBook,
            slug: slug,
            name: name,
            metadataURI: metadataURI,
            active: true,
            registeredAt: uint64(block.timestamp),
            updatedAt: uint64(block.timestamp)
        });
        s.keys.push(vdrKey);
        emit VdrRegistered(vdrKey, slug, addressBook, name);
    }

    /// @inheritdoc IKanonVDRResolver
    function setAddressBook(string calldata slug, address newAddressBook)
        external
        override
        onlyRole(GOVERNANCE_ROLE)
        whenNotPaused
    {
        if (newAddressBook == address(0)) revert ZeroAddressBook();
        Vdr storage v = _mustGet(slug);
        address old = v.addressBook;
        v.addressBook = newAddressBook;
        v.updatedAt = uint64(block.timestamp);
        emit VdrAddressBookUpdated(keccak256(bytes(slug)), old, newAddressBook);
    }

    /// @inheritdoc IKanonVDRResolver
    function setActive(string calldata slug, bool active_) external override onlyRole(GOVERNANCE_ROLE) whenNotPaused {
        Vdr storage v = _mustGet(slug);
        v.active = active_;
        v.updatedAt = uint64(block.timestamp);
        emit VdrActiveSet(keccak256(bytes(slug)), active_);
    }

    /// @inheritdoc IKanonVDRResolver
    function setMetadata(string calldata slug, string calldata name, string calldata metadataURI)
        external
        override
        onlyRole(GOVERNANCE_ROLE)
        whenNotPaused
    {
        Vdr storage v = _mustGet(slug);
        v.name = name;
        v.metadataURI = metadataURI;
        v.updatedAt = uint64(block.timestamp);
        emit VdrMetadataUpdated(keccak256(bytes(slug)), name, metadataURI);
    }

    /// @inheritdoc IKanonVDRResolver
    function keyOf(string calldata slug) external pure override returns (bytes32) {
        return keccak256(bytes(slug));
    }

    /// @inheritdoc IKanonVDRResolver
    function getVdr(string calldata slug) external view override returns (Vdr memory) {
        return _mustGet(slug);
    }

    /// @inheritdoc IKanonVDRResolver
    function exists(string calldata slug) external view override returns (bool) {
        return _s().vdrs[keccak256(bytes(slug))].registeredAt != 0;
    }

    /// @inheritdoc IKanonVDRResolver
    function isActive(string calldata slug) external view override returns (bool) {
        Vdr storage v = _s().vdrs[keccak256(bytes(slug))];
        return v.registeredAt != 0 && v.active;
    }

    /// @inheritdoc IKanonVDRResolver
    function vdrCount() external view override returns (uint256) {
        return _s().keys.length;
    }

    /// @inheritdoc IKanonVDRResolver
    function slugAt(uint256 index) external view override returns (string memory) {
        ResolverStorage storage s = _s();
        require(index < s.keys.length, "OOB");
        return s.vdrs[s.keys[index]].slug;
    }

    /// @inheritdoc IKanonVDRResolver
    function addressBookOf(string calldata slug) external view override returns (address) {
        return _mustGet(slug).addressBook;
    }

    /// @inheritdoc IKanonVDRResolver
    function registriesOf(string calldata slug)
        external
        view
        override
        returns (IKanonAddressBook.Registries memory)
    {
        return _book(slug).registries();
    }

    /// @inheritdoc IKanonVDRResolver
    function didRegistryOf(string calldata slug) external view override returns (address) {
        return _book(slug).didRegistry();
    }

    /// @inheritdoc IKanonVDRResolver
    function schemaRegistryOf(string calldata slug) external view override returns (address) {
        return _book(slug).schemaRegistry();
    }

    /// @inheritdoc IKanonVDRResolver
    function credentialDefinitionRegistryOf(string calldata slug) external view override returns (address) {
        return _book(slug).credentialDefinitionRegistry();
    }

    /// @inheritdoc IKanonVDRResolver
    function organizationRegistryOf(string calldata slug) external view override returns (address) {
        return _book(slug).organizationRegistry();
    }

    /// @inheritdoc IKanonVDRResolver
    function anonCredsStatusRegistryOf(string calldata slug) external view override returns (address) {
        return _book(slug).anonCredsStatusRegistry();
    }

    /// @inheritdoc IKanonVDRResolver
    function resolveDid(string calldata slug, string calldata did)
        external
        view
        override
        returns (IDIDRegistry.DIDDocument memory)
    {
        return IDIDRegistry(_book(slug).didRegistry()).resolveDID(did);
    }

    /// @inheritdoc IKanonVDRResolver
    function resolveSchema(string calldata slug, bytes32 schemaId)
        external
        view
        override
        returns (ISchemaRegistry.Schema memory)
    {
        return ISchemaRegistry(_book(slug).schemaRegistry()).getSchema(schemaId);
    }

    /// @inheritdoc IKanonVDRResolver
    function resolveCredentialDefinition(string calldata slug, bytes32 credDefId)
        external
        view
        override
        returns (ICredentialDefinitionRegistry.CredentialDefinition memory)
    {
        return ICredentialDefinitionRegistry(_book(slug).credentialDefinitionRegistry())
            .getCredentialDefinition(credDefId);
    }

    /// @inheritdoc IKanonVDRResolver
    function isOrgApprovedAndActive(string calldata slug, bytes32 orgId) external view override returns (bool) {
        return IOrganizationRegistry(_book(slug).organizationRegistry()).isApprovedAndActive(orgId);
    }

    /// @inheritdoc IKanonVDRResolver
    function isDidActive(string calldata slug, string calldata did) external view override returns (bool) {
        IDIDRegistry r = IDIDRegistry(_book(slug).didRegistry());
        return r.exists(did) && !r.isDeactivated(did);
    }

    /// @inheritdoc IKanonVDRResolver
    function isSchemaActive(string calldata slug, bytes32 schemaId) external view override returns (bool) {
        return ISchemaRegistry(_book(slug).schemaRegistry()).isActive(schemaId);
    }

    /// @inheritdoc IKanonVDRResolver
    function isCredDefActive(string calldata slug, bytes32 credDefId) external view override returns (bool) {
        return ICredentialDefinitionRegistry(_book(slug).credentialDefinitionRegistry()).isActive(credDefId);
    }

    function _mustGet(string calldata slug) private view returns (Vdr storage v) {
        v = _s().vdrs[keccak256(bytes(slug))];
        if (v.registeredAt == 0) revert VdrNotFound(slug);
    }

    /// @dev Reads ignore `active` — retiring a VDR must not break existing resolution.
    function _book(string calldata slug) private view returns (IKanonAddressBook) {
        return IKanonAddressBook(_mustGet(slug).addressBook);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    function _authorizeUpgrade(address) internal override onlyRole(UPGRADER_ROLE) {}
}
