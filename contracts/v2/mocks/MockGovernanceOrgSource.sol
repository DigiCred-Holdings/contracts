// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

contract MockGovernanceOrgSource {
    // getter name must match IKanonOrgRegistry.governanceOrgId()
    // solhint-disable-next-line immutable-vars-naming
    bytes16 public immutable governanceOrgId;

    constructor(bytes16 governanceOrgId_) {
        governanceOrgId = governanceOrgId_;
    }
}
