import { randomBytes } from "crypto";
import { expect } from "chai";
import hre, { ethers, upgrades } from "hardhat";
import { AbiCoder, BaseContract, ContractFactory, hexlify, keccak256, toBeHex, toUtf8Bytes } from "ethers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

import {
  IKanonDidRegistry,
  IPoseidonT4,
  KanonCredDefRegistry,
  KanonDidRegistry,
  KanonOrgRegistry,
  KanonRevocationRegistry,
  KanonSchemaRegistry,
  MockKanonNrVerifier,
} from "../../typechain-types";

export const Status = { NONE: 0, PENDING: 1, APPROVED: 2, SUSPENDED: 3, REVOKED: 4, ARCHIVED: 5 } as const;
export const SchemaKind = { GOVERNED: 0, ORG_OWNED: 1 } as const;
export const ALL_CAPS = { canRegisterDid: true, canCreateOwnSchemas: true, canIssue: true };
export const NO_CAPS = { canRegisterDid: false, canCreateOwnSchemas: false, canIssue: false };

// instrumented bytecode blows the gas budget and the per-opcode trace runs coverage out of heap
export function skipUnderCoverage(ctx: Mocha.Context): void {
  if ((hre as { __SOLIDITY_COVERAGE_RUNNING?: boolean }).__SOLIDITY_COVERAGE_RUNNING) ctx.skip();
}

export function uuidV4(): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  return hexlify(b);
}

export function erc7201Slot(namespace: string): string {
  const inner = BigInt(keccak256(toUtf8Bytes(namespace))) - 1n;
  const outer = BigInt(keccak256(AbiCoder.defaultAbiCoder().encode(["uint256"], [inner])));
  return toBeHex(outer & ~0xffn, 32);
}

export function slotOffset(slot: string, offset: number): string {
  return toBeHex(BigInt(slot) + BigInt(offset), 32);
}

export function fragment(name: string): string {
  return ethers.encodeBytes32String(name);
}

export interface RoleSigners {
  admin: HardhatEthersSigner;
  upgrader: HardhatEthersSigner;
  config: HardhatEthersSigner;
  governance: HardhatEthersSigner;
  pauser: HardhatEthersSigner;
}

export interface Registries {
  roles: RoleSigners;
  others: HardhatEthersSigner[];
  governanceOrgId: string;
  orgs: KanonOrgRegistry;
  dids: KanonDidRegistry;
  schemas: KanonSchemaRegistry;
  credDefs: KanonCredDefRegistry;
  revocations: KanonRevocationRegistry;
  hasher: IPoseidonT4;
  verifier: MockKanonNrVerifier;
}

export interface RolesArg {
  admin: string;
  upgrader: string;
  config: string;
  governance: string;
  pauser: string;
}

export function rolesArg(roles: RoleSigners): RolesArg {
  return {
    admin: roles.admin.address,
    upgrader: roles.upgrader.address,
    config: roles.config.address,
    governance: roles.governance.address,
    pauser: roles.pauser.address,
  };
}

async function proxy<T>(name: string, args: unknown[]): Promise<T> {
  const factory: ContractFactory = await ethers.getContractFactory(name);
  const contract: BaseContract = await upgrades.deployProxy(factory, args, { kind: "uups" });
  await contract.waitForDeployment();
  return contract as unknown as T;
}

export const VKEY_HASH = ethers.id("mock verification_key.json");
export const GRACE_SECONDS = 60;

export async function deployHasher(): Promise<IPoseidonT4> {
  const lib = await ethers.deployContract("PoseidonT4");
  await lib.waitForDeployment();
  return (await ethers.getContractAt("IPoseidonT4", await lib.getAddress())) as unknown as IPoseidonT4;
}

export async function deployMockVerifier(vkeyHash: string = VKEY_HASH, isDev = true): Promise<MockKanonNrVerifier> {
  const v = await ethers.deployContract("MockKanonNrVerifier", [vkeyHash, isDev]);
  await v.waitForDeployment();
  return v as unknown as MockKanonNrVerifier;
}

export async function deployRegistries(): Promise<Registries> {
  const [, admin, upgrader, config, governance, pauser, ...others] = await ethers.getSigners();
  const roles: RoleSigners = { admin, upgrader, config, governance, pauser };
  const r = rolesArg(roles);
  const governanceOrgId = uuidV4();

  const orgs = await proxy<KanonOrgRegistry>("KanonOrgRegistry", [r, governanceOrgId, "Kanon Test VDR"]);
  const dids = await proxy<KanonDidRegistry>("KanonDidRegistry", [r, await orgs.getAddress()]);
  const schemas = await proxy<KanonSchemaRegistry>("KanonSchemaRegistry", [r, await orgs.getAddress()]);
  const credDefs = await proxy<KanonCredDefRegistry>("KanonCredDefRegistry", [
    r,
    await orgs.getAddress(),
    await schemas.getAddress(),
    await dids.getAddress(),
  ]);
  const hasher = await deployHasher();
  const verifier = await deployMockVerifier();
  const revocations = await proxy<KanonRevocationRegistry>("KanonRevocationRegistry", [
    r,
    await orgs.getAddress(),
    await dids.getAddress(),
    await credDefs.getAddress(),
    await hasher.getAddress(),
    await verifier.getAddress(),
    GRACE_SECONDS,
  ]);

  return { roles, others, governanceOrgId, orgs, dids, schemas, credDefs, revocations, hasher, verifier };
}

export function minimalDidDoc(): IKanonDidRegistry.DidDocumentStruct {
  const id = ethers.encodeBytes32String("key-1");
  return {
    verificationMethods: [{ id, vmType: 0, publicKey: "0x" + "ab".repeat(32) }],
    authentication: [id],
    assertionMethod: [id],
    keyAgreement: [],
    capabilityInvocation: [],
    capabilityDelegation: [],
    services: [],
  };
}

// registers the org DID (PENDING) and approves it through governance, the only way a DID gets APPROVED
export async function registerApprovedDid(reg: Registries, admin: HardhatEthersSigner, orgId: string): Promise<void> {
  await reg.dids.connect(admin).registerDid(orgId, minimalDidDoc());
  await reg.dids.connect(reg.roles.governance).setDidStatus(orgId, Status.APPROVED);
}

export async function registerOrg(
  reg: Registries,
  admin: { address: string },
  caps: { canRegisterDid: boolean; canCreateOwnSchemas: boolean; canIssue: boolean } = ALL_CAPS,
  status: number = Status.APPROVED,
): Promise<string> {
  const orgId = uuidV4();
  await reg.orgs.connect(reg.roles.governance).registerOrg(orgId, admin.address, "Test Org", caps, status);
  return orgId;
}

export async function addMember(
  reg: Registries,
  admin: HardhatEthersSigner,
  orgId: string,
  member: HardhatEthersSigner,
): Promise<void> {
  await reg.orgs.connect(admin).addMember(orgId, member.address);
  await reg.orgs.connect(member).acceptMembership(orgId);
}

export async function expectUpgradeOnlyByUpgrader(
  name: string,
  target: BaseContract,
  roles: RoleSigners,
  intruder: HardhatEthersSigner,
): Promise<void> {
  const factory: ContractFactory = await ethers.getContractFactory(name);
  const impl = await factory.deploy();
  await impl.waitForDeployment();
  const asProxy = await ethers.getContractAt("KanonRegistryBase", await target.getAddress());
  for (const signer of [intruder, roles.admin, roles.governance, roles.config]) {
    await expect(asProxy.connect(signer).upgradeToAndCall(await impl.getAddress(), "0x"))
      .to.be.revertedWithCustomError(asProxy, "AccessControlUnauthorizedAccount")
      .withArgs(signer.address, await asProxy.UPGRADER_ROLE());
  }
  const upgraded = await upgrades.upgradeProxy(await target.getAddress(), factory.connect(roles.upgrader), {
    kind: "uups",
  });
  expect(await upgrades.erc1967.getImplementationAddress(await upgraded.getAddress())).to.not.equal(ethers.ZeroAddress);
  await asProxy.connect(roles.upgrader).upgradeToAndCall(await impl.getAddress(), "0x");
  expect(await upgrades.erc1967.getImplementationAddress(await target.getAddress())).to.equal(await impl.getAddress());
}

export async function expectPauseRoles(target: BaseContract, roles: RoleSigners, intruder: HardhatEthersSigner): Promise<void> {
  const base = await ethers.getContractAt("KanonRegistryBase", await target.getAddress());
  const pauserRole = await base.PAUSER_ROLE();
  await expect(base.connect(intruder).pause())
    .to.be.revertedWithCustomError(base, "AccessControlUnauthorizedAccount")
    .withArgs(intruder.address, pauserRole);
  await expect(base.connect(roles.governance).pause()).to.be.revertedWithCustomError(base, "AccessControlUnauthorizedAccount");
  await base.connect(roles.pauser).pause();
  expect(await base.paused()).to.equal(true);
  await expect(base.connect(intruder).unpause()).to.be.revertedWithCustomError(base, "AccessControlUnauthorizedAccount");
}

export async function unpause(target: BaseContract, roles: RoleSigners): Promise<void> {
  const base = await ethers.getContractAt("KanonRegistryBase", await target.getAddress());
  await base.connect(roles.pauser).unpause();
}

export async function storageAt(target: BaseContract, slot: string): Promise<string> {
  return ethers.provider.getStorage(await target.getAddress(), slot);
}

export function addressWord(address: string): string {
  return ethers.zeroPadValue(address.toLowerCase(), 32);
}
