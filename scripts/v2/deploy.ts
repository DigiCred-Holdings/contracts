import { ethers, upgrades } from "hardhat";
import { BaseContract, Signer } from "ethers";
import { IPoseidonT4, KanonResolverRegistry, KanonVdrInfo } from "../../typechain-types";
import {
  GovernanceDeployment,
  VotingParams,
  deployGovernance,
  handOverDeployAllowlist,
  handOverGovernance,
  proposeAndExecute,
  requireDeployAllowlistOwner,
  requireDeployableChain,
  requireMinMembers,
  requireVerifierAllowed,
} from "./lib";

// quorum is max(2 FOR votes, 50 percent rounded up), so 3 members need 2 and 5 need 3
export const KANON_QUORUM_PERCENT = 50;
export const DEFAULT_GRACE_SECONDS = 60;

export interface DeployKanonParams extends Omit<VotingParams, "quorumPercent"> {
  quorumPercent?: number;
  pauser: string;
  members: string[];
}

export interface KanonDeployment extends GovernanceDeployment {
  resolver: KanonResolverRegistry;
  hasher: IPoseidonT4;
  deployAllowlistHandedOver: boolean;
}

export interface DeployVdrParams extends VotingParams {
  kanon: KanonDeployment;
  name: string;
  governanceOrgId: string;
  governanceOrgName: string;
  endpoint: string;
  members: string[];
  pauser: string;
  verifier: string;
  graceSeconds?: number;
}

export interface VdrRegistries {
  orgRegistry: BaseContract;
  didRegistry: BaseContract;
  schemaRegistry: BaseContract;
  credDefRegistry: BaseContract;
  revocationRegistry: BaseContract;
}

export interface VdrDeployment extends GovernanceDeployment {
  name: string;
  registries: VdrRegistries;
  info: KanonVdrInfo;
}

interface Roles {
  admin: string;
  upgrader: string;
  config: string;
  governance: string;
  pauser: string;
}

async function deployUups(name: string, args: unknown[]): Promise<BaseContract> {
  const factory = await ethers.getContractFactory(name);
  const proxy = await upgrades.deployProxy(factory, args, { kind: "uups" });
  await proxy.waitForDeployment();
  return proxy;
}

export async function deployKanon(p: DeployKanonParams): Promise<KanonDeployment> {
  requireMinMembers(p.members);
  await requireDeployableChain(ethers.provider);
  await requireDeployAllowlistOwner();
  const hasher = await ethers.deployContract("PoseidonT4");
  await hasher.waitForDeployment();
  const gov = await deployGovernance({
    ...p,
    quorumPercent: p.quorumPercent ?? KANON_QUORUM_PERCENT,
    name: "Kanon",
    symbol: "KANON",
  });
  const timelock = await gov.timelock.getAddress();
  const resolver = (await deployUups("KanonResolverRegistry", [
    timelock,
    timelock,
    timelock,
    p.pauser,
  ])) as unknown as KanonResolverRegistry;
  await handOverGovernance(gov);
  // the bootstrap signer stays a deployer, so deployVdr and later creates still work after this
  const deployAllowlistHandedOver = await handOverDeployAllowlist(timelock);
  const hasherAt = (await ethers.getContractAt("IPoseidonT4", await hasher.getAddress())) as unknown as IPoseidonT4;
  return { ...gov, resolver, hasher: hasherAt, deployAllowlistHandedOver };
}

export async function deployVdr(p: DeployVdrParams): Promise<VdrDeployment> {
  requireMinMembers(p.members);
  const chainId = await requireDeployableChain(ethers.provider);
  const verifier = await ethers.getContractAt("IKanonNrVerifier", p.verifier);
  requireVerifierAllowed(await verifier.IS_DEV(), chainId);
  const gov = await deployGovernance({ ...p, name: `Kanon ${p.name}`, symbol: `KANON-${p.name.toUpperCase()}` });
  const kanonTimelock = await p.kanon.timelock.getAddress();
  const roles: Roles = {
    admin: kanonTimelock,
    upgrader: kanonTimelock,
    config: kanonTimelock,
    governance: await gov.timelock.getAddress(),
    pauser: p.pauser,
  };

  const orgRegistry = await deployUups("KanonOrgRegistry", [roles, p.governanceOrgId, p.governanceOrgName]);
  const orgs = await orgRegistry.getAddress();
  const didRegistry = await deployUups("KanonDidRegistry", [roles, orgs]);
  const dids = await didRegistry.getAddress();
  const schemaRegistry = await deployUups("KanonSchemaRegistry", [roles, orgs]);
  const credDefRegistry = await deployUups("KanonCredDefRegistry", [
    roles,
    orgs,
    await schemaRegistry.getAddress(),
    dids,
  ]);
  const revocationRegistry = await deployUups("KanonRevocationRegistry", [
    roles,
    orgs,
    dids,
    await credDefRegistry.getAddress(),
    await p.kanon.hasher.getAddress(),
    p.verifier,
    p.graceSeconds ?? DEFAULT_GRACE_SECONDS,
  ]);
  const registries: VdrRegistries = { orgRegistry, didRegistry, schemaRegistry, credDefRegistry, revocationRegistry };

  const info = (await deployUups("KanonVdrInfo", [
    roles,
    p.name,
    {
      orgRegistry: orgs,
      didRegistry: dids,
      schemaRegistry: await schemaRegistry.getAddress(),
      credDefRegistry: await credDefRegistry.getAddress(),
      revocationRegistry: await revocationRegistry.getAddress(),
    },
    {
      governor: await gov.governor.getAddress(),
      timelock: await gov.timelock.getAddress(),
      membership: await gov.membership.getAddress(),
    },
    p.endpoint,
  ])) as unknown as KanonVdrInfo;

  await handOverGovernance(gov);
  return { ...gov, name: p.name, registries, info };
}

export async function registerVdrViaKanon(
  kanon: KanonDeployment,
  vdr: VdrDeployment,
  metadataURI: string,
  voters: Signer[],
): Promise<bigint> {
  const calldata = kanon.resolver.interface.encodeFunctionData("registerVdr", [
    vdr.name,
    await vdr.info.getAddress(),
    metadataURI,
  ]);
  return proposeAndExecute(
    kanon.governor,
    [await kanon.resolver.getAddress()],
    [0n],
    [calldata],
    `Register VDR ${vdr.name}`,
    voters,
  );
}
