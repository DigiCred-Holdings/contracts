import { ethers, upgrades } from "hardhat";
import { Signer } from "ethers";
import { KanonVdrInfo, MockGovernanceOrgSource } from "../../typechain-types";

export const GOVERNANCE_ORG_ID = "0x3f2504e04f8941d39a0c0305e82c3301";

export interface InfoRoles {
  admin: Signer;
  upgrader: Signer;
  config: Signer;
  governance: Signer;
  pauser: Signer;
}

export async function deployMockOrgSource(): Promise<MockGovernanceOrgSource> {
  const mock = await ethers.deployContract("MockGovernanceOrgSource", [GOVERNANCE_ORG_ID]);
  await mock.waitForDeployment();
  return mock as unknown as MockGovernanceOrgSource;
}

export async function roleAddresses(r: InfoRoles): Promise<Record<keyof InfoRoles, string>> {
  return {
    admin: await r.admin.getAddress(),
    upgrader: await r.upgrader.getAddress(),
    config: await r.config.getAddress(),
    governance: await r.governance.getAddress(),
    pauser: await r.pauser.getAddress(),
  };
}

export async function deployVdrInfo(
  name: string,
  roles: Record<keyof InfoRoles, string>,
  orgRegistry: string,
  endpoint = "https://gov.example/vdr",
): Promise<KanonVdrInfo> {
  const filler = ethers.Wallet.createRandom().address;
  const factory = await ethers.getContractFactory("KanonVdrInfo");
  const proxy = await upgrades.deployProxy(
    factory,
    [
      roles,
      name,
      {
        orgRegistry,
        didRegistry: filler,
        schemaRegistry: filler,
        credDefRegistry: filler,
        revocationRegistry: filler,
      },
      { governor: filler, timelock: filler, membership: filler },
      endpoint,
    ],
    { kind: "uups" },
  );
  await proxy.waitForDeployment();
  return proxy as unknown as KanonVdrInfo;
}
