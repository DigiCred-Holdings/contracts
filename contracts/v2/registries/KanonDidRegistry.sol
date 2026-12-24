// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";
import {KanonRegistryBase} from "../lib/KanonRegistryBase.sol";
import {IKanonOrgRegistry} from "../interfaces/IKanonOrgRegistry.sol";
import {IKanonDidRegistry} from "../interfaces/IKanonDidRegistry.sol";

contract KanonDidRegistry is KanonRegistryBase, IKanonDidRegistry {
    /// @custom:storage-location erc7201:kanon.v2.KanonDidRegistry
    struct DidStorage {
        IKanonOrgRegistry orgs;
        mapping(bytes16 => DidRecord) dids;
        bool didApprovalRequired;
        mapping(bytes16 => uint64) version;
        mapping(bytes16 => uint64) changed;
        mapping(bytes16 => string[]) alsoKnownAs;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.v2.KanonDidRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0x19f1caba4fb405c99cf28ac98695af6a6db8e13e2373ab361ce68179cba3d000;

    uint256 private constant MAX_ENTRIES = 16;
    // an ML-DSA-87 key as a base58btc Multikey or a base64url JWK, with room to spare
    uint256 private constant MAX_PUBLIC_KEY = 4096;
    uint256 private constant MAX_SERVICE_TYPE = 64;
    uint256 private constant MAX_ENDPOINT = 512;
    uint256 private constant MAX_ALSO_KNOWN_AS = 512;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(Roles calldata roles, IKanonOrgRegistry orgs) external initializer {
        __KanonRegistryBase_init(roles);
        if (address(orgs) == address(0)) revert ZeroAddress();
        DidStorage storage s = _s();
        s.orgs = orgs;
        s.didApprovalRequired = true;
        emit DidApprovalRequiredSet(true);
    }

    function registerDid(bytes16 orgId, DidDocument calldata doc) external whenNotPaused {
        DidStorage storage s = _s();
        _onlyAdmin(s, orgId);
        _requireOrgApproved(s, orgId);
        if (!s.orgs.capabilitiesOf(orgId).canRegisterDid) revert MissingCapability(orgId);
        DidRecord storage rec = s.dids[orgId];
        if (rec.status != KanonTypes.Status.NONE) revert DidExists(orgId);

        _validate(doc);
        _store(rec.doc, doc);
        rec.status = s.didApprovalRequired ? KanonTypes.Status.PENDING : KanonTypes.Status.APPROVED;
        rec.createdAt = uint64(block.timestamp);
        rec.updatedAt = uint64(block.timestamp);
        emit DidRegistered(orgId, rec.status);
        _recordVersion(s, orgId, doc);
    }

    function updateDid(bytes16 orgId, DidDocument calldata doc) external whenNotPaused {
        DidStorage storage s = _s();
        DidRecord storage rec = _updatable(s, orgId);

        _validate(doc);
        _store(rec.doc, doc);
        rec.updatedAt = uint64(block.timestamp);
        emit DidUpdated(orgId);
        _recordVersion(s, orgId, doc);
    }

    function setAlsoKnownAs(bytes16 orgId, string[] calldata uris) external whenNotPaused {
        DidStorage storage s = _s();
        DidRecord storage rec = _updatable(s, orgId);

        _validateAlsoKnownAs(uris);
        s.alsoKnownAs[orgId] = uris;
        rec.updatedAt = uint64(block.timestamp);
        _recordVersion(s, orgId, rec.doc);
        emit AlsoKnownAsSet(orgId, s.version[orgId], uris);
    }

    function setDidStatus(bytes16 orgId, KanonTypes.Status to) external whenNotPaused onlyRole(GOVERNANCE_ROLE) {
        DidStorage storage s = _s();
        DidRecord storage rec = _existing(s, orgId);
        // the governance org DID names every governed schema, so like the org it is never closed (SCH-007)
        if (orgId == s.orgs.governanceOrgId() && (to == KanonTypes.Status.REVOKED || to == KanonTypes.Status.ARCHIVED)) {
            revert GovernanceOrgNotClosable(orgId);
        }
        KanonTypes.Status from = rec.status;
        KanonTypes.requireTransition(from, to, true);
        rec.status = to;
        rec.updatedAt = uint64(block.timestamp);
        emit DidStatusChanged(orgId, from, to, true);
    }

    function setDidApprovalRequired(bool required) external whenNotPaused onlyRole(GOVERNANCE_ROLE) {
        _s().didApprovalRequired = required;
        emit DidApprovalRequiredSet(required);
    }

    function didApprovalRequired() external view returns (bool) {
        return _s().didApprovalRequired;
    }

    function getDid(bytes16 orgId) external view returns (DidRecord memory) {
        return _existing(_s(), orgId);
    }

    function exists(bytes16 orgId) external view returns (bool) {
        return _s().dids[orgId].status != KanonTypes.Status.NONE;
    }

    function versionOf(bytes16 orgId) external view returns (uint64 latestVersion, uint64 changed) {
        DidStorage storage s = _s();
        return (s.version[orgId], s.changed[orgId]);
    }

    function alsoKnownAsOf(bytes16 orgId) external view returns (string[] memory) {
        return _s().alsoKnownAs[orgId];
    }

    function dependencies() external view returns (address orgs) {
        return address(_s().orgs);
    }

    function stateOf(bytes16 orgId) external view returns (KanonTypes.Status didStatus, KanonTypes.Status orgStatus) {
        DidStorage storage s = _s();
        return (s.dids[orgId].status, s.orgs.statusOf(orgId));
    }

    function _validate(DidDocument calldata doc) private pure {
        _validateVerificationMethods(doc);
        _validateRefs(doc, doc.authentication);
        _validateRefs(doc, doc.assertionMethod);
        _validateRefs(doc, doc.keyAgreement);
        _validateRefs(doc, doc.capabilityInvocation);
        _validateRefs(doc, doc.capabilityDelegation);
        _validateServices(doc);
    }

    function _validateVerificationMethods(DidDocument calldata doc) private pure {
        uint256 vmCount = doc.verificationMethods.length;
        if (vmCount == 0) revert EmptyVerificationMethods();
        if (vmCount > MAX_ENTRIES) revert TooManyEntries();
        for (uint256 i = 0; i < vmCount; ++i) {
            VerificationMethod calldata vm = doc.verificationMethods[i];
            _requireFragment(vm.id);
            for (uint256 j = 0; j < i; ++j) {
                if (doc.verificationMethods[j].id == vm.id) revert DuplicateFragment(vm.id);
            }
            _validateKey(vm);
        }
    }

    function _validateServices(DidDocument calldata doc) private pure {
        uint256 svcCount = doc.services.length;
        if (svcCount > MAX_ENTRIES) revert TooManyEntries();
        for (uint256 i = 0; i < svcCount; ++i) {
            Service calldata svc = doc.services[i];
            _requireFragment(svc.id);
            for (uint256 j = 0; j < i; ++j) {
                if (doc.services[j].id == svc.id) revert DuplicateFragment(svc.id);
            }
            for (uint256 j = 0; j < doc.verificationMethods.length; ++j) {
                if (doc.verificationMethods[j].id == svc.id) revert DuplicateFragment(svc.id);
            }
            uint256 typeLen = bytes(svc.serviceType).length;
            uint256 endpointLen = bytes(svc.endpoint).length;
            if (typeLen == 0 || endpointLen == 0) revert EmptyField();
            if (typeLen > MAX_SERVICE_TYPE || endpointLen > MAX_ENDPOINT) revert FieldTooLarge();
        }
    }

    function _validateAlsoKnownAs(string[] calldata uris) private pure {
        if (uris.length > MAX_ENTRIES) revert TooManyEntries();
        bytes32[] memory hashes = new bytes32[](uris.length);
        for (uint256 i = 0; i < uris.length; ++i) {
            uint256 len = bytes(uris[i]).length;
            if (len == 0) revert EmptyField();
            if (len > MAX_ALSO_KNOWN_AS) revert FieldTooLarge();
            hashes[i] = keccak256(bytes(uris[i]));
            for (uint256 j = 0; j < i; ++j) {
                if (hashes[j] == hashes[i]) revert DuplicateAlsoKnownAs(uris[i]);
            }
        }
    }

    function _validateKey(VerificationMethod calldata vm) private pure {
        uint256 keyLen = vm.publicKey.length;
        if (keyLen == 0) revert EmptyField();
        if (vm.vmType == VmType.Ed25519VerificationKey2020) {
            if (keyLen != 32) revert InvalidPublicKey();
        } else if (vm.vmType == VmType.EcdsaSecp256k1VerificationKey2019) {
            if (keyLen != 33 || (vm.publicKey[0] != 0x02 && vm.publicKey[0] != 0x03)) revert InvalidPublicKey();
        } else if (vm.vmType == VmType.Bls12381G2Key2020) {
            if (keyLen != 96) revert InvalidPublicKey();
        } else if (keyLen > MAX_PUBLIC_KEY) {
            revert FieldTooLarge();
        }
    }

    /// Shared fragment grammar [A-Za-z0-9._-]{1,32}, right padded with zeros.
    function _requireFragment(bytes32 id) private pure {
        if (id == bytes32(0)) revert EmptyFragment();
        bool ended = false;
        for (uint256 i = 0; i < 32; ++i) {
            bytes1 c = id[i];
            if (c == 0) {
                ended = true;
            } else if (ended || !_isFragmentChar(c)) {
                revert InvalidFragment(id);
            }
        }
    }

    function _isFragmentChar(bytes1 c) private pure returns (bool) {
        return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c == 0x2d || c == 0x2e
            || c == 0x5f;
    }

    function _validateRefs(DidDocument calldata doc, bytes32[] calldata refs) private pure {
        if (refs.length > MAX_ENTRIES) revert TooManyEntries();
        for (uint256 i = 0; i < refs.length; ++i) {
            for (uint256 j = 0; j < i; ++j) {
                if (refs[j] == refs[i]) revert DuplicateFragment(refs[i]);
            }
            bool found = false;
            for (uint256 j = 0; j < doc.verificationMethods.length; ++j) {
                if (doc.verificationMethods[j].id == refs[i]) {
                    found = true;
                    break;
                }
            }
            if (!found) revert UnknownVerificationMethod(refs[i]);
        }
    }

    function _store(DidDocument storage dst, DidDocument calldata doc) private {
        delete dst.verificationMethods;
        for (uint256 i = 0; i < doc.verificationMethods.length; ++i) {
            dst.verificationMethods.push(doc.verificationMethods[i]);
        }
        dst.authentication = doc.authentication;
        dst.assertionMethod = doc.assertionMethod;
        dst.keyAgreement = doc.keyAgreement;
        dst.capabilityInvocation = doc.capabilityInvocation;
        dst.capabilityDelegation = doc.capabilityDelegation;
        delete dst.services;
        for (uint256 i = 0; i < doc.services.length; ++i) {
            dst.services.push(doc.services[i]);
        }
    }

    /// ERC-1056 style history in logs, walked back from changed through each event's previousChange.
    function _recordVersion(DidStorage storage s, bytes16 orgId, DidDocument memory doc) private {
        uint64 next = s.version[orgId] + 1;
        emit DidDocumentSet(orgId, next, s.changed[orgId], doc);
        s.version[orgId] = next;
        s.changed[orgId] = uint64(block.number);
    }

    function _onlyAdmin(DidStorage storage s, bytes16 orgId) private view {
        if (!s.orgs.isAdmin(orgId, msg.sender)) revert NotOrgAdmin(orgId, msg.sender);
    }

    function _requireOrgApproved(DidStorage storage s, bytes16 orgId) private view {
        if (s.orgs.statusOf(orgId) != KanonTypes.Status.APPROVED) revert OrgNotApproved(orgId);
    }

    /// A SUSPENDED org can rotate, so a replaced admin swaps exposed keys before governance reinstates the org.
    function _requireOrgCanRotate(DidStorage storage s, bytes16 orgId) private view {
        KanonTypes.Status status = s.orgs.statusOf(orgId);
        if (status != KanonTypes.Status.APPROVED && status != KanonTypes.Status.SUSPENDED) revert OrgNotApproved(orgId);
    }

    function _updatable(DidStorage storage s, bytes16 orgId) private view returns (DidRecord storage rec) {
        _onlyAdmin(s, orgId);
        _requireOrgCanRotate(s, orgId);
        rec = _existing(s, orgId);
        if (rec.status != KanonTypes.Status.APPROVED && rec.status != KanonTypes.Status.PENDING) revert DidNotActive(orgId);
    }

    function _existing(DidStorage storage s, bytes16 orgId) private view returns (DidRecord storage rec) {
        rec = s.dids[orgId];
        if (rec.status == KanonTypes.Status.NONE) revert DidNotFound(orgId);
    }

    function _s() private pure returns (DidStorage storage s) {
        assembly {
            s.slot := STORAGE_SLOT
        }
    }
}
