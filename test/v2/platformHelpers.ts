import hre, { ethers, upgrades } from "hardhat";
import { setCode, setStorageAt } from "@nomicfoundation/hardhat-network-helpers";
import { AbiCoder, Signer, keccak256, toBeHex, zeroPadValue } from "ethers";
import { KanonDeployAllowlist, KanonVdrInfo, MockGovernanceOrgSource } from "../../typechain-types";
import { DEPLOY_ALLOWLIST_ADDRESS } from "../../scripts/v2/lib";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const PROXY_FQN = "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy";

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

export function mappingSlot(account: string): string {
  return keccak256(AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [account, 1]));
}

/** Writes the same code and storage as the genesis alloc does. */
export async function predeploy(owner: string, deployers: string[]): Promise<{ allowlist: KanonDeployAllowlist; impl: string }> {
  const impl = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
  await setCode(DEPLOY_ALLOWLIST_ADDRESS, (await hre.artifacts.readArtifact(PROXY_FQN)).deployedBytecode);
  await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, IMPLEMENTATION_SLOT, zeroPadValue(impl, 32));
  await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, 0, zeroPadValue(owner, 32));
  const arrayBase = BigInt(keccak256(toBeHex(2, 32)));
  for (const [i, d] of deployers.entries()) {
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(d), toBeHex(1, 32));
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, arrayBase + BigInt(i), zeroPadValue(d, 32));
  }
  await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, 2, toBeHex(deployers.length, 32));
  const allowlist = (await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS)) as unknown as KanonDeployAllowlist;
  return { allowlist, impl };
}
