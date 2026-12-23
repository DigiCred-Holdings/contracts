import hre, { ethers, upgrades } from "hardhat";
import { BaseContract, Signer } from "ethers";
import { IKanonDidRegistry, IPoseidonT4, KanonResolverRegistry, KanonVdrInfo } from "../../typechain-types";
import {
  DeployAllowlistHandover,
  DeployJournal,
  ERC1967_PROXY,
  GovernanceDeployment,
  NO_JOURNAL,
  VotingParams,
  deployGovernance,
  handOverDeployAllowlist,
  proposeAndExecute,
  requireDeployAllowlistOwner,
  requireDeployableChain,
  requireDeploySigner,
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
  deployAllowlistHandover: DeployAllowlistHandover;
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

/**
 * The implementation goes out before the proxy is planned, so the planned nonce can only go to the proxy. An unmined
 * proxy from an earlier run is settled or dropped first, since the implementation would take its nonce.
 */
async function deployUups(journal: DeployJournal, key: string, name: string, args: unknown[]): Promise<BaseContract> {
  const factory = await ethers.getContractFactory(name);
  const done = await journal.settled(key, ERC1967_PROXY);
  if (done !== undefined) return factory.attach(done);
  const impl = String(await upgrades.deployImplementation(factory, { kind: "uups" }));
  // lazy, since verify-vdr.ts imports this file
  const { runsBuild } = await import("./verify-vdr");
  const artifact = await hre.artifacts.readArtifact(name);
  if (!(await runsBuild(impl, `${artifact.sourceName}:${artifact.contractName}`))) {
    throw new Error(`the ${name} implementation ${impl} from the OpenZeppelin manifest is not this checkout's build, check .openzeppelin`);
  }
  const proxy = await journal.deploy(key, ERC1967_PROXY, (o) =>
    upgrades.deployProxy(factory, args, { kind: "uups", txOverrides: o, redeployImplementation: "never" }),
  );
  return factory.attach(proxy);
}

export async function deployKanon(p: DeployKanonParams, journal: DeployJournal = NO_JOURNAL): Promise<KanonDeployment> {
  requireMinMembers(p.members);
  const deployer = await requireDeploySigner();
  await requireDeployableChain(ethers.provider, deployer.address);
  await requireDeployAllowlistOwner(journal.recorded("kanon.timelock")?.address);
  const hasher = await journal.deploy("kanon.poseidonT4", "PoseidonT4", (o) => ethers.deployContract("PoseidonT4", [], o));
  const gov = await deployGovernance(
    {
      ...p,
      quorumPercent: p.quorumPercent ?? KANON_QUORUM_PERCENT,
      name: "Kanon",
      symbol: "KANON",
    },
    journal,
    "kanon",
  );
  const timelock = await gov.timelock.getAddress();
  const resolver = (await deployUups(journal, "kanon.resolver", "KanonResolverRegistry", [
    timelock,
    timelock,
    timelock,
    p.pauser,
  ])) as unknown as KanonResolverRegistry;
  // the bootstrap signer stays a deployer, so deployVdr and later creates still work after this
  const deployAllowlistHandover = await handOverDeployAllowlist(timelock);
  const hasherAt = (await ethers.getContractAt("IPoseidonT4", hasher)) as unknown as IPoseidonT4;
  return { ...gov, resolver, hasher: hasherAt, deployAllowlistHandover };
}

export async function deployVdr(p: DeployVdrParams, journal: DeployJournal = NO_JOURNAL): Promise<VdrDeployment> {
  requireMinMembers(p.members);
  const deployer = await requireDeploySigner();
  const chainId = await requireDeployableChain(ethers.provider, deployer.address);
  const verifier = await ethers.getContractAt("IKanonNrVerifier", p.verifier);
  requireVerifierAllowed(await verifier.IS_DEV(), chainId);
  const key = `vdr.${p.name}`;
  const gov = await deployGovernance({ ...p, name: `Kanon ${p.name}`, symbol: `KANON-${p.name.toUpperCase()}` }, journal, key);
  const kanonTimelock = await p.kanon.timelock.getAddress();
  const roles: Roles = {
    admin: kanonTimelock,
    upgrader: kanonTimelock,
    config: kanonTimelock,
    governance: await gov.timelock.getAddress(),
    pauser: p.pauser,
  };

  const orgRegistry = await deployUups(journal, `${key}.orgRegistry`, "KanonOrgRegistry", [roles, p.governanceOrgId, p.governanceOrgName]);
  const orgs = await orgRegistry.getAddress();
  const didRegistry = await deployUups(journal, `${key}.didRegistry`, "KanonDidRegistry", [roles, orgs]);
  const dids = await didRegistry.getAddress();
  const schemaRegistry = await deployUups(journal, `${key}.schemaRegistry`, "KanonSchemaRegistry", [roles, orgs]);
  const credDefRegistry = await deployUups(journal, `${key}.credDefRegistry`, "KanonCredDefRegistry", [
    roles,
    orgs,
    await schemaRegistry.getAddress(),
    dids,
  ]);
  const revocationRegistry = await deployUups(journal, `${key}.revocationRegistry`, "KanonRevocationRegistry", [
    roles,
    orgs,
    dids,
    await credDefRegistry.getAddress(),
    await p.kanon.hasher.getAddress(),
    p.verifier,
    p.graceSeconds ?? DEFAULT_GRACE_SECONDS,
  ]);
  const registries: VdrRegistries = { orgRegistry, didRegistry, schemaRegistry, credDefRegistry, revocationRegistry };

  const info = (await deployUups(journal, `${key}.info`, "KanonVdrInfo", [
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

  return { ...gov, name: p.name, registries, info };
}

export interface Proposal {
  targets: string[];
  values: bigint[];
  calldatas: string[];
  description: string;
}

export async function registerVdrProposal(resolver: string, name: string, info: string, metadataURI: string): Promise<Proposal> {
  const iface = (await ethers.getContractAt("KanonResolverRegistry", resolver)).interface;
  return {
    targets: [resolver],
    values: [0n],
    calldatas: [iface.encodeFunctionData("registerVdr", [name, info, metadataURI])],
    description: `Register VDR ${name}`,
  };
}

export async function registerVdrViaKanon(
  kanon: KanonDeployment,
  vdr: VdrDeployment,
  metadataURI: string,
  voters: Signer[],
): Promise<bigint> {
  const p = await registerVdrProposal(await kanon.resolver.getAddress(), vdr.name, await vdr.info.getAddress(), metadataURI);
  return proposeAndExecute(kanon.governor, p.targets, p.values, p.calldatas, p.description, voters);
}

const DID_APPROVED = 2;

/** Requirements section 16.1 step 7: one VDR proposal registers the governance org DID and approves it. */
export async function governanceDidProposal(
  name: string,
  orgRegistry: string,
  didRegistry: string,
  doc: IKanonDidRegistry.DidDocumentStruct,
): Promise<Proposal> {
  const orgId = await (await ethers.getContractAt("KanonOrgRegistry", orgRegistry)).governanceOrgId();
  const dids = await ethers.getContractAt("KanonDidRegistry", didRegistry);
  const calldatas = [dids.interface.encodeFunctionData("registerDid", [orgId, doc])];
  if (await dids.didApprovalRequired()) calldatas.push(dids.interface.encodeFunctionData("setDidStatus", [orgId, DID_APPROVED]));
  return {
    targets: calldatas.map(() => didRegistry),
    values: calldatas.map(() => 0n),
    calldatas,
    description: `Register the ${name} governance org DID`,
  };
}

export async function registerGovernanceDid(vdr: VdrDeployment, doc: IKanonDidRegistry.DidDocumentStruct, voters: Signer[]): Promise<bigint> {
  const p = await governanceDidProposal(
    vdr.name,
    await vdr.registries.orgRegistry.getAddress(),
    await vdr.registries.didRegistry.getAddress(),
    doc,
  );
  return proposeAndExecute(vdr.governor, p.targets, p.values, p.calldatas, p.description, voters);
}
