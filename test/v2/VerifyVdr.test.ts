import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { mine, time } from "@nomicfoundation/hardhat-network-helpers";
import { getCreateAddress } from "ethers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { KanonDeployment, VdrDeployment, deployKanon, deployVdr, registerGovernanceDid, registerVdrViaKanon } from "../../scripts/v2/deploy";
import { proposeAndExecute, withProposer } from "../../scripts/v2/lib";
import { GOVERNANCE_POLICY, VetParams, ZERO_ROOT, describeGovernance, describeVdr, membersOf, vetVdr } from "../../scripts/v2/verify-vdr";
import { KanonGovernor, KanonOrgRegistry, KanonRevocationRegistry, KanonSchemaRegistry } from "../../typechain-types";
import { deployMockOrgSource, deployVdrInfo } from "./platformHelpers";
import { ALL_CAPS, Status, deployMockVerifier, deployRegistries, minimalDidDoc, uuidV4 } from "./helpers";

const VOTING = { votingDelay: 1, votingPeriod: 5, quorumPercent: 51, timelockDelay: 60 };
const KANON_TIMING = { votingDelay: 1, votingPeriod: 5, timelockDelay: 60 };
const GOVERNANCE_ORG_ID = "0x3f2504e04f8941d39a0c0305e82c3301";

interface RegistryAddresses {
  orgRegistry: string;
  didRegistry: string;
  schemaRegistry: string;
  credDefRegistry: string;
  revocationRegistry: string;
}

function plain(r: RegistryAddresses): RegistryAddresses {
  return {
    orgRegistry: r.orgRegistry,
    didRegistry: r.didRegistry,
    schemaRegistry: r.schemaRegistry,
    credDefRegistry: r.credDefRegistry,
    revocationRegistry: r.revocationRegistry,
  };
}

interface Stack {
  kanon: KanonDeployment;
  vdr: VdrDeployment;
  members: HardhatEthersSigner[];
  outsider: HardhatEthersSigner;
  deployer: HardhatEthersSigner;
  params: VetParams;
  vet: () => Promise<string[]>;
}

async function deployStack(quorumPercent = VOTING.quorumPercent, graceSeconds?: number): Promise<Stack> {
  const [deployer, m1, m2, outsider, pauser, m3] = await ethers.getSigners();
  const members = [m1, m2, m3];
  const verifier = await ethers.deployContract("KanonNrVerifierV2");
  const kanon = await deployKanon({ ...KANON_TIMING, pauser: pauser.address, members: members.map((m) => m.address) });
  const vdr = await deployVdr({
    ...VOTING,
    quorumPercent,
    kanon,
    name: "wyedu",
    governanceOrgId: GOVERNANCE_ORG_ID,
    governanceOrgName: "Wyoming Education Governance",
    endpoint: "https://governance.wyedu.example",
    members: members.map((m) => m.address),
    pauser: pauser.address,
    verifier: await verifier.getAddress(),
    graceSeconds,
  });
  const params: VetParams = {
    info: await vdr.info.getAddress(),
    kanonTimelock: await kanon.timelock.getAddress(),
    pauser: pauser.address,
    resolver: await kanon.resolver.getAddress(),
  };
  return { kanon, vdr, members, outsider, deployer, params, vet: async () => (await vetVdr(params)).problems };
}

async function impersonate<T>(address: string, f: (signer: HardhatEthersSigner) => Promise<T>): Promise<T> {
  await ethers.provider.send("hardhat_impersonateAccount", [address]);
  await ethers.provider.send("hardhat_setBalance", [address, "0x56BC75E2D63100000"]);
  try {
    return await f(await ethers.getSigner(address));
  } finally {
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [address]);
  }
}

describe("v2 verify-vdr", () => {
  it("passes a deployVdr stack before and after it is registered, and flags one an outsider controls", async () => {
    const s = await deployStack();
    expect(await s.vet()).to.deep.equal([]);
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    expect(await s.vet()).to.deep.equal([]);

    const o = s.outsider.address;
    const rogue = await deployVdrInfo("rogue", { admin: o, upgrader: o, config: o, governance: o, pauser: o }, await (await deployMockOrgSource()).getAddress());
    const { problems } = await vetVdr({ ...s.params, info: await rogue.getAddress() });
    expect(problems.some((x) => /^info .*DEFAULT_ADMIN held by \[0x/.test(x) && x.includes(o))).to.equal(true);
    expect(problems.some((x) => /^info .*UPGRADER held by/.test(x))).to.equal(true);
    expect(problems.some((x) => /^revocationRegistry .*not an ERC-1967 proxy/.test(x))).to.equal(true);
    expect(problems.some((x) => /no verifier/.test(x))).to.equal(true);
    expect(problems.some((x) => /^vdrGovernor .*not the audited .*KanonGovernor build/.test(x))).to.equal(true);
  });

  it("prints the members and governance settings, and pins the empty tree root", async () => {
    const s = await deployStack();
    const g = await s.vdr.info.governance();
    expect(await membersOf(g.membership)).to.deep.equal(s.members.map((m) => m.address));
    const lines = await describeGovernance({ governor: g.governor, timelock: g.timelock, membership: g.membership }, "vdr");
    expect(lines[0]).to.equal(`vdr members: ${s.members.map((m) => m.address).join(", ")}`);
    expect(lines[1]).to.equal("vdr votingDelay 1 blocks, votingPeriod 5 blocks, quorum 51 percent, proposalThreshold 1, timelock delay 60 s");
    expect(await describeVdr(s.params.info)).to.deep.equal([
      "vdr revocation graceSeconds 60 s",
      `vdr governance org DID ${GOVERNANCE_ORG_ID} NONE`,
    ]);
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    await registerGovernanceDid(s.vdr, minimalDidDoc(), s.members.slice(0, 2));
    expect((await describeVdr(s.params.info))[1]).to.equal(`vdr governance org DID ${GOVERNANCE_ORG_ID} APPROVED`);
    expect(await s.vet()).to.deep.equal([]);
    const reg = await deployRegistries();
    expect(await reg.revocations.zeroRoot()).to.equal(ZERO_ROOT);
  });

  it("lists upgrades a Kanon proposal made and flags any other implementation change", async () => {
    const s = await deployStack();
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    const schemas = await s.vdr.registries.schemaRegistry.getAddress();
    const asProxy = await ethers.getContractAt("KanonRegistryBase", schemas);
    const next = await (await ethers.deployContract("KanonSchemaRegistry")).getAddress();
    const upgrade = asProxy.interface.encodeFunctionData("upgradeToAndCall", [next, "0x"]);
    await proposeAndExecute(s.kanon.governor, [schemas], [0n], [upgrade], "Upgrade the schema registry", s.members.slice(0, 2));
    const report = await vetVdr(s.params);
    expect(report.problems).to.deep.equal([]);
    expect(report.upgrades).to.have.length(1);
    expect(report.upgrades[0]).to.match(new RegExp(`^schemaRegistry ${schemas}: upgraded to ${next} by a Kanon proposal in tx 0x[0-9a-f]{64}$`));

    const other = await (await ethers.deployContract("KanonOrgRegistry")).getAddress();
    await impersonate(s.params.kanonTimelock, (t) => asProxy.connect(t).upgradeToAndCall(other, "0x"));
    let problems = await s.vet();
    expect(problems.some((x) => /^schemaRegistry .*is not the audited .*KanonSchemaRegistry build/.test(x))).to.equal(true);
    expect(problems.some((x) => x.startsWith(`schemaRegistry ${schemas}: upgraded to ${other} outside a Kanon proposal in tx 0x`))).to.equal(true);

    await impersonate(s.params.kanonTimelock, (t) => asProxy.connect(t).upgradeToAndCall(next, "0x"));
    problems = await s.vet();
    expect(problems).to.have.length(2);
    expect(problems.every((x) => /^schemaRegistry .*: upgraded to 0x[0-9a-fA-F]{40} outside a Kanon proposal in tx 0x/.test(x))).to.equal(true);
  });

  it("flags registries wired to contracts outside the VDR and an accept-all verifier (audit PoC A)", async () => {
    const s = await deployStack();
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    const regs = await s.vdr.info.registries();
    const vdrTimelock = await s.vdr.timelock.getAddress();
    const roles = { admin: s.params.kanonTimelock, upgrader: s.params.kanonTimelock, config: s.params.kanonTimelock, governance: vdrTimelock, pauser: s.params.pauser };
    const liarOrgs = await deployMockOrgSource();
    const liar = await upgrades.deployProxy(
      await ethers.getContractFactory("KanonCredDefRegistry"),
      [roles, await liarOrgs.getAddress(), regs.schemaRegistry, regs.didRegistry],
      { kind: "uups" },
    );
    const liarAddress = await liar.getAddress();
    await impersonate(s.params.kanonTimelock, (t) =>
      s.vdr.info.connect(t).setRegistries({
        orgRegistry: regs.orgRegistry,
        didRegistry: regs.didRegistry,
        schemaRegistry: regs.schemaRegistry,
        credDefRegistry: liarAddress,
        revocationRegistry: regs.revocationRegistry,
      }),
    );
    let problems = await s.vet();
    expect(problems).to.deep.equal([
      `credDefRegistry ${liarAddress}: dependencies() orgs is ${await liarOrgs.getAddress()}, expected ${regs.orgRegistry}`,
      `revocationRegistry ${regs.revocationRegistry}: dependencies() credDefs is ${regs.credDefRegistry}, expected ${liarAddress}`,
    ]);

    const acceptAll = await deployMockVerifier(ethers.id("accept all"), false);
    const revocations = s.vdr.registries.revocationRegistry as unknown as KanonRevocationRegistry;
    await impersonate(s.params.kanonTimelock, async (t) => {
      await revocations.connect(t).setVerifier(3, acceptAll.getAddress());
      await revocations.connect(t).setActiveCircuit(3);
    });
    problems = await s.vet();
    expect(problems).to.include(
      `revocationRegistry: verifier ${await acceptAll.getAddress()} for circuit 3 is not the audited contracts/v2/verifiers/KanonNrVerifierV2.sol:KanonNrVerifierV2 build`,
    );
  });

  it("flags a registry behind a proxy that forwards to the audited build but keeps a backdoor (audit PoC B)", async () => {
    const s = await deployStack();
    const regs = await s.vdr.info.registries();
    const vdrTimelock = await s.vdr.timelock.getAddress();
    const roles = { admin: s.params.kanonTimelock, upgrader: s.params.kanonTimelock, config: s.params.kanonTimelock, governance: vdrTimelock, pauser: s.params.pauser };
    const impl = await upgrades.erc1967.getImplementationAddress(regs.didRegistry);
    const dids = await ethers.getContractAt("KanonDidRegistry", regs.didRegistry);
    const init = dids.interface.encodeFunctionData("initialize", [roles, regs.orgRegistry]);
    const backdoor = await ethers.deployContract("MockBackdoorProxy", [impl, init]);
    const backdoorAddress = await backdoor.getAddress();
    expect(await (await ethers.getContractAt("KanonDidRegistry", backdoorAddress)).dependencies()).to.equal(regs.orgRegistry);
    await impersonate(s.params.kanonTimelock, (t) =>
      s.vdr.info.connect(t).setRegistries({ ...plain(regs), didRegistry: backdoorAddress }),
    );
    const problems = await s.vet();
    expect(problems).to.include(`didRegistry ${backdoorAddress}: proxy runtime is not the stock OZ ERC1967Proxy`);
  });

  it("flags a VDR timelock with a canceller, an extra proposer, an executor or another admin", async () => {
    const s = await deployStack();
    const timelock = s.vdr.timelock;
    const o = s.outsider.address;
    await impersonate(await timelock.getAddress(), async (t) => {
      const asTimelock = timelock.connect(t);
      for (const [name, role] of [
        ["CANCELLER", await timelock.CANCELLER_ROLE()],
        ["PROPOSER", await timelock.PROPOSER_ROLE()],
        ["EXECUTOR", await timelock.EXECUTOR_ROLE()],
        ["DEFAULT_ADMIN", await timelock.DEFAULT_ADMIN_ROLE()],
      ]) {
        await asTimelock.grantRole(role, o);
        const problems = await s.vet();
        expect(problems).to.have.length(1);
        expect(problems[0]).to.match(new RegExp(`^vdrTimelock .*${name} held by \\[`));
        expect(problems[0]).to.include(o);
        await asTimelock.revokeRole(role, o);
      }
    });
    expect(await s.vet()).to.deep.equal([]);
  });

  it("flags a timelock call scheduled outside the Governor even after the role is gone (audit PoC C)", async () => {
    const s = await deployStack();
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    const orgs = s.vdr.registries.orgRegistry as unknown as KanonOrgRegistry;
    await proposeAndExecute(
      s.vdr.governor,
      [await orgs.getAddress()],
      [0n],
      [orgs.interface.encodeFunctionData("registerOrg", [uuidV4(), s.members[0].address, "School", ALL_CAPS, Status.APPROVED])],
      "Register a school",
      s.members.slice(0, 2),
    );
    expect(await s.vet()).to.deep.equal([]);

    const timelock = s.vdr.timelock;
    const timelockAddress = await timelock.getAddress();
    const proposer = await timelock.PROPOSER_ROLE();
    const bomb = timelock.interface.encodeFunctionData("grantRole", [proposer, s.outsider.address]);
    await impersonate(timelockAddress, (t) => timelock.connect(t).grantRole(proposer, s.outsider.address));
    await timelock.connect(s.outsider).schedule(timelockAddress, 0n, bomb, ethers.ZeroHash, ethers.ZeroHash, 3600n);
    await impersonate(timelockAddress, (t) => timelock.connect(t).revokeRole(proposer, s.outsider.address));

    const problems = await s.vet();
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^vdrTimelock .*operation 0x[0-9a-f]{64} \(pending, target .*selector 0x2f2ff15d\) was scheduled outside the Governor/);
  });

  it("flags settings outside the governance policy", async () => {
    const s = await deployStack();
    const policy = { ...GOVERNANCE_POLICY, maxQuorumPercent: 50n };
    expect((await vetVdr({ ...s.params, policy })).problems).to.deep.equal([
      `vdrGovernor ${await s.vdr.governor.getAddress()}: quorum is 51 percent, policy allows 20 to 50`,
    ]);
    for (const quorum of [20, 100]) expect(await (await deployStack(quorum)).vet()).to.deep.equal([]);
  });

  it("flags a revocation grace above the policy, which deployVdr takes as a parameter (REV-015, NFR-005)", async () => {
    const s = await deployStack(VOTING.quorumPercent, 600);
    const revocations = (await s.vdr.info.registries()).revocationRegistry;
    expect(await s.vet()).to.deep.equal([`revocationRegistry ${revocations}: graceSeconds() is 600, policy allows at most 60`]);
    expect((await describeVdr(s.params.info))[0]).to.equal("vdr revocation graceSeconds 600 s");
    expect(await (await deployStack(VOTING.quorumPercent, 30)).vet()).to.deep.equal([]);
  });

  it("flags a second VDR name that points at the contracts of a registered one (SC-010)", async () => {
    const s = await deployStack();
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    const regs = await s.vdr.info.registries();
    const g = await s.vdr.info.governance();
    const vdrTimelock = await s.vdr.timelock.getAddress();
    const roles = { admin: s.params.kanonTimelock, upgrader: s.params.kanonTimelock, config: s.params.kanonTimelock, governance: vdrTimelock, pauser: s.params.pauser };
    const alias = await upgrades.deployProxy(
      await ethers.getContractFactory("KanonVdrInfo"),
      [roles, "nyedu", plain(regs), { governor: g.governor, timelock: g.timelock, membership: g.membership }, "https://gov.example/nyedu"],
      { kind: "uups" },
    );
    const { problems } = await vetVdr({ ...s.params, info: await alias.getAddress() });
    expect(problems).to.include(`orgRegistry ${regs.orgRegistry}: already used by VDR wyedu`);
    expect(problems).to.include(`timelock ${g.timelock}: already used by VDR wyedu`);
    expect(problems.filter((x) => /already used by VDR wyedu/.test(x))).to.have.length(8);
  });
});

const ROLE_IDS = ["DEFAULT_ADMIN", "UPGRADER", "CONFIG", "GOVERNANCE", "PAUSER"].map((r) => (r === "DEFAULT_ADMIN" ? ethers.ZeroHash : ethers.id(`kanon.v2.${r}_ROLE`)));

/** A bootstrap that held every role at initialize, used them, then handed each to the expected holder and renounced. */
async function deployResidueStack(s: Stack): Promise<{ info: string; revocations: KanonRevocationRegistry; acceptAll: string }> {
  const d = s.deployer.address;
  const roles = { admin: d, upgrader: d, config: d, governance: d, pauser: d };
  const uups = async (name: string, args: unknown[]): Promise<string> =>
    (await upgrades.deployProxy(await ethers.getContractFactory(name), args, { kind: "uups" })).getAddress();
  const regs = await s.vdr.info.registries();
  const orgs = await uups("KanonOrgRegistry", [roles, GOVERNANCE_ORG_ID, "Wyoming Education Governance"]);
  const dids = await uups("KanonDidRegistry", [roles, orgs]);
  const schemas = await uups("KanonSchemaRegistry", [roles, orgs]);
  const credDefs = await uups("KanonCredDefRegistry", [roles, orgs, schemas, dids]);
  const oldRevocations = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
  const deps = await oldRevocations.dependencies();
  const verifier = await oldRevocations.verifierOf(2);
  const revocationsAddress = await uups("KanonRevocationRegistry", [roles, orgs, dids, credDefs, deps.hasher, verifier, 60]);
  const g = await s.vdr.info.governance();
  const registries = { orgRegistry: orgs, didRegistry: dids, schemaRegistry: schemas, credDefRegistry: credDefs, revocationRegistry: revocationsAddress };
  const info = await uups("KanonVdrInfo", [roles, "nyedu", registries, { governor: g.governor, timelock: g.timelock, membership: g.membership }, "https://gov.example/nyedu"]);

  const orgRegistry = await ethers.getContractAt("KanonOrgRegistry", orgs);
  await orgRegistry.registerOrg(uuidV4(), s.outsider.address, "Issuer nobody voted on", ALL_CAPS, Status.APPROVED);
  const revocations = await ethers.getContractAt("KanonRevocationRegistry", revocationsAddress);
  const acceptAll = await (await deployMockVerifier(ethers.id("accept all"), false)).getAddress();
  await revocations.setVerifier(3, acceptAll);
  await revocations.setActiveCircuit(3);
  await revocations.setActiveCircuit(2);

  const holders = [s.params.kanonTimelock, s.params.kanonTimelock, s.params.kanonTimelock, g.timelock, s.params.pauser];
  for (const address of [orgs, dids, schemas, credDefs, revocationsAddress, info]) {
    const c = await ethers.getContractAt("KanonRegistryBase", address);
    for (const [i, role] of ROLE_IDS.entries()) await c.grantRole(role, holders[i]);
    for (const role of [...ROLE_IDS].reverse()) await c.renounceRole(role, d);
  }
  return { info, revocations, acceptAll };
}

describe("v2 verify-vdr role history and fresh stack", () => {
  it("flags a stack whose bootstrap held every role, planted state and then handed over (audit residue PoC)", async () => {
    const s = await deployStack();
    const residue = await deployResidueStack(s);
    const report = await vetVdr({ ...s.params, info: residue.info });
    expect(report.registered).to.equal(false);
    const d = s.deployer.address;
    const has = (re: RegExp): boolean => report.problems.some((x) => re.test(x));
    for (const label of ["info", "orgRegistry", "didRegistry", "schemaRegistry", "credDefRegistry", "revocationRegistry"]) {
      expect(has(new RegExp(`^${label} .*: the proxy constructor granted DEFAULT_ADMIN to ${d}, expected ${s.params.kanonTimelock}$`)), label).to.equal(true);
      expect(has(new RegExp(`^${label} .*: granted GOVERNANCE to .* outside the proxy constructor and Kanon proposals`)), label).to.equal(true);
      expect(has(new RegExp(`^${label} .*: revoked UPGRADER from ${d} outside the proxy constructor and Kanon proposals`)), label).to.equal(true);
    }
    expect(report.problems.filter((x) => / held by \[/.test(x))).to.deep.equal([]);
    expect(has(/^orgRegistry .*: 2 orgs registered, expected only the governance org$/)).to.equal(true);
    expect(has(new RegExp(`^orgRegistry .*: the governance org admin is ${d}, expected the VDR timelock`))).to.equal(true);
    expect(has(/^revocationRegistry .*: verifier for circuit 3 set after the proxy constructor/)).to.equal(true);
    expect(has(/^revocationRegistry .*: active circuit changed after the proxy constructor/)).to.equal(true);
    expect(has(/^orgRegistry .*: changed in tx 0x[0-9a-f]{64} before the VDR is registered/)).to.equal(true);
    expect(report.problems).to.include(
      `revocationRegistry: verifier ${residue.acceptAll} for circuit 3 is not the audited contracts/v2/verifiers/KanonNrVerifierV2.sol:KanonNrVerifierV2 build`,
    );
  });

  it("vets the verifier of every circuit, not only the active one", async () => {
    const s = await deployStack();
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    const revocations = s.vdr.registries.revocationRegistry as unknown as KanonRevocationRegistry;
    const acceptAll = await (await deployMockVerifier(ethers.id("accept all"), false)).getAddress();
    const target = await revocations.getAddress();
    const calls = [revocations.interface.encodeFunctionData("setVerifier", [3, acceptAll])];
    await proposeAndExecute(s.kanon.governor, [target], [0n], calls, "Verifier for circuit 3", s.members.slice(0, 2));
    expect(await revocations.activeCircuit()).to.equal(2n);
    expect(await s.vet()).to.deep.equal([
      `revocationRegistry: verifier ${acceptAll} for circuit 3 is not the audited contracts/v2/verifiers/KanonNrVerifierV2.sol:KanonNrVerifierV2 build`,
    ]);
  });

  it("flags a fresh-stack change a Kanon proposal can make before registerVdr, and a pause", async () => {
    const s = await deployStack();
    const revocations = s.vdr.registries.revocationRegistry as unknown as KanonRevocationRegistry;
    const target = await revocations.getAddress();
    const verifier = await revocations.verifierOf(2);
    const calls = [revocations.interface.encodeFunctionData("setVerifier", [3, verifier]), revocations.interface.encodeFunctionData("setActiveCircuit", [3])];
    await proposeAndExecute(s.kanon.governor, [target, target], [0n, 0n], calls, "Circuit 3 before registration", s.members.slice(0, 2));
    const [, , , , pauser] = await ethers.getSigners();
    await (await ethers.getContractAt("KanonRegistryBase", target)).connect(pauser).pause();
    const problems = await s.vet();
    expect(problems).to.have.length(4);
    expect(problems).to.include(`revocationRegistry ${target}: paused`);
    for (const re of [
      /verifier for circuit 3 set after the proxy constructor in tx 0x[0-9a-f]{64}$/,
      /active circuit changed after the proxy constructor in tx 0x[0-9a-f]{64}$/,
      /changed in tx 0x[0-9a-f]{64} before the VDR is registered, outside the proxy constructor and Kanon proposals$/,
    ]) {
      expect(problems.filter((x) => x.startsWith(`revocationRegistry ${target}: `) && re.test(x)), String(re)).to.have.length(1);
    }
  });
});

describe("v2 verify-vdr foreign governance", () => {
  it("flags a foreign VDR timelock and a Governor wired to another timelock or membership", async () => {
    const s = await deployStack();
    await registerVdrViaKanon(s.kanon, s.vdr, "", s.members.slice(0, 2));
    const { deployer } = s;
    const [, m1, m2, , , m3] = await ethers.getSigners();
    const governor = await s.vdr.governor.getAddress();
    const timelock = await s.vdr.timelock.getAddress();
    const membership = await s.vdr.membership.getAddress();
    const vetWith = (g: { governor: string; timelock: string; membership: string }): Promise<string[]> =>
      impersonate(s.params.kanonTimelock, async (t) => {
        await s.vdr.info.connect(t).setGovernance(g);
        return s.vet();
      });

    const hostile = await ethers.deployContract("TimelockController", [60, [], [ethers.ZeroAddress], deployer.address]);
    const hostileAddress = await hostile.getAddress();
    await hostile.grantRole(await hostile.PROPOSER_ROLE(), governor);
    await hostile.renounceRole(await hostile.DEFAULT_ADMIN_ROLE(), deployer.address);
    let problems = await vetWith({ governor, timelock: hostileAddress, membership });
    expect(problems.filter((x) => x.startsWith("vdr"))).to.deep.equal([
      `vdrTimelock ${hostileAddress}: not the audited contracts/v2/governance/KanonTimelockV2.sol:KanonTimelockV2 build`,
      `vdrMembership ${membership}: owner() is ${timelock}, expected ${hostileAddress}`,
      `vdrGovernor ${governor}: timelock() is ${timelock}, expected ${hostileAddress}`,
    ]);

    const instant = await ethers.deployContract("KanonTimelockV2", [0, [], [ethers.ZeroAddress], ethers.ZeroAddress]);
    problems = await vetWith({ governor, timelock: await instant.getAddress(), membership });
    expect(problems.some((x) => /^vdrTimelock .*getMinDelay\(\) is 0, policy allows 1 to 604800/.test(x))).to.equal(true);

    const otherTimelock = await ethers.deployContract("KanonTimelockV2", [60, [], [ethers.ZeroAddress], ethers.ZeroAddress]);
    const wrongTimelock = await ethers.deployContract("KanonGovernor", ["g", membership, await otherTimelock.getAddress(), 1, 5, 51]);
    const wrongTimelockAddress = await wrongTimelock.getAddress();
    problems = await vetWith({ governor: wrongTimelockAddress, timelock, membership });
    expect(problems).to.include(`vdrGovernor ${wrongTimelockAddress}: timelock() is ${await otherTimelock.getAddress()}, expected ${timelock}`);

    const otherMembership = await ethers.deployContract("KanonMembership", ["m", "M", deployer.address, []]);
    const wrongToken = await ethers.deployContract("KanonGovernor", ["g", await otherMembership.getAddress(), timelock, 1, 5, 51]);
    const wrongTokenAddress = await wrongToken.getAddress();
    problems = await vetWith({ governor: wrongTokenAddress, timelock, membership });
    expect(problems).to.include(`vdrGovernor ${wrongTokenAddress}: token() is ${await otherMembership.getAddress()}, expected ${membership}`);

    const votes = await ethers.deployContract("MockVotes");
    const votesAddress = await votes.getAddress();
    for (const [i, m] of [m1, m2, m3].entries()) await votes.mint(m.address, i + 1);
    const onVotes = await ethers.deployContract("KanonGovernor", ["g", votesAddress, timelock, 1, 5, 51]);
    problems = await vetWith({ governor: await onVotes.getAddress(), timelock, membership: votesAddress });
    expect(problems.filter((x) => x.startsWith("vdrMembership"))).to.deep.equal([
      `vdrMembership ${votesAddress}: not the audited contracts/v2/governance/KanonMembership.sol:KanonMembership build`,
    ]);

    const eoaOwned = await ethers.deployContract("KanonMembership", ["m", "M", deployer.address, [m1.address, m2.address]]);
    const eoaOwnedAddress = await eoaOwned.getAddress();
    const onEoaOwned = await ethers.deployContract("KanonGovernor", ["g", eoaOwnedAddress, timelock, 1, 5, 51]);
    problems = await vetWith({ governor: await onEoaOwned.getAddress(), timelock, membership: eoaOwnedAddress });
    expect(problems.filter((x) => x.startsWith("vdrMembership"))).to.deep.equal([
      `vdrMembership ${eoaOwnedAddress}: owner() is ${deployer.address}, expected ${timelock}`,
      `vdrMembership ${eoaOwnedAddress}: 2 members, expected at least 3`,
    ]);

    const pending = await ethers.deployContract("KanonMembership", ["m", "M", timelock, [m1.address, m2.address, m3.address]]);
    const pendingAddress = await pending.getAddress();
    await impersonate(timelock, (t) => pending.connect(t).transferOwnership(deployer.address));
    const onPending = await ethers.deployContract("KanonGovernor", ["g", pendingAddress, timelock, 1, 5, 51]);
    problems = await vetWith({ governor: await onPending.getAddress(), timelock, membership: pendingAddress });
    expect(problems.filter((x) => x.startsWith("vdrMembership"))).to.deep.equal([
      `vdrMembership ${pendingAddress}: pendingOwner() is ${deployer.address}, expected none`,
    ]);

    expect(await vetWith({ governor, timelock, membership })).to.deep.equal([]);
  });
});

interface Passed {
  targets: string[];
  values: bigint[];
  calldatas: string[];
  descriptionHash: string;
}

/** Proposes and passes a proposal without queueing it, so a test can queue or execute it inside another tx. */
async function pass(governor: KanonGovernor, targets: string[], calldatas: string[], description: string, voters: HardhatEthersSigner[]): Promise<Passed> {
  const values = targets.map(() => 0n);
  const bound = withProposer(description, voters[0].address);
  const descriptionHash = ethers.id(bound);
  await governor.connect(voters[0]).propose(targets, values, calldatas, bound);
  const proposalId = await governor.hashProposal(targets, values, calldatas, descriptionHash);
  await mine(VOTING.votingDelay + 1);
  for (const voter of voters) await governor.connect(voter).castVote(proposalId, 1);
  await mine(VOTING.votingPeriod + 1);
  return { targets, values, calldatas, descriptionHash };
}

/** Any contract that makes several calls in one tx. Here a delay 0 timelock the attacker controls. */
async function deployBundler(attacker: HardhatEthersSigner): Promise<{ address: string; run: (targets: string[], payloads: string[]) => Promise<void> }> {
  const bundler = await ethers.deployContract("TimelockController", [0, [attacker.address], [attacker.address], ethers.ZeroAddress], attacker);
  const run = async (targets: string[], payloads: string[]): Promise<void> => {
    const values = targets.map(() => 0n);
    await bundler.connect(attacker).scheduleBatch(targets, values, payloads, ethers.ZeroHash, ethers.ZeroHash, 0n);
    await bundler.connect(attacker).executeBatch(targets, values, payloads, ethers.ZeroHash, ethers.ZeroHash);
  };
  return { address: await bundler.getAddress(), run };
}

describe("v2 verify-vdr attribution by cause", () => {
  const GOVERNANCE_ROLE = ethers.id("kanon.v2.GOVERNANCE_ROLE");
  const PLANTED = "0x9b2b3c4d5e6f40718293a4b5c6d7e8f9";

  it("flags writes bundled into the same tx as a permissionless Kanon execute (audit bundling PoC)", async () => {
    const s = await deployStack();
    const bundler = await deployBundler(s.outsider);
    const g = await s.vdr.info.governance();
    const roles = { admin: s.params.kanonTimelock, upgrader: s.params.kanonTimelock, config: s.params.kanonTimelock, governance: g.timelock, pauser: s.params.pauser };
    const uups = async (name: string, args: unknown[]): Promise<string> =>
      (await upgrades.deployProxy(await ethers.getContractFactory(name), args, { kind: "uups" })).getAddress();
    const regs = await s.vdr.info.registries();
    const orgs = await uups("KanonOrgRegistry", [roles, GOVERNANCE_ORG_ID, "Gov"]);
    const dids = await uups("KanonDidRegistry", [roles, orgs]);
    const schemas = await uups("KanonSchemaRegistry", [{ ...roles, governance: bundler.address }, orgs]);
    const credDefs = await uups("KanonCredDefRegistry", [roles, orgs, schemas, dids]);
    const old = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
    const revs = await uups("KanonRevocationRegistry", [roles, orgs, dids, credDefs, (await old.dependencies()).hasher, await old.verifierOf(2), 60]);
    const registries = { orgRegistry: orgs, didRegistry: dids, schemaRegistry: schemas, credDefRegistry: credDefs, revocationRegistry: revs };
    const info = await uups("KanonVdrInfo", [roles, "nyedu", registries, { governor: g.governor, timelock: g.timelock, membership: g.membership }, "https://gov.example/nyedu"]);

    const sr = (await ethers.getContractAt("KanonSchemaRegistry", schemas)) as unknown as KanonSchemaRegistry;
    const takeBack = await pass(
      s.kanon.governor,
      [schemas, schemas],
      [sr.interface.encodeFunctionData("grantRole", [GOVERNANCE_ROLE, g.timelock]), sr.interface.encodeFunctionData("revokeRole", [GOVERNANCE_ROLE, bundler.address])],
      "Take back GOVERNANCE on the nyedu schema registry",
      s.members.slice(0, 2),
    );
    await s.kanon.governor.queue(takeBack.targets, takeBack.values, takeBack.calldatas, takeBack.descriptionHash);
    await time.increase(VOTING.timelockDelay + 1);
    const salt = ethers.toBeHex((BigInt(await s.kanon.governor.getAddress()) << 96n) ^ BigInt(takeBack.descriptionHash), 32);
    const plant = sr.interface.encodeFunctionData("registerGovernedSchema", [PLANTED, "Planted", "1.0", ["a", "b"]]);
    const execute = s.kanon.timelock.interface.encodeFunctionData("executeBatch", [takeBack.targets, takeBack.values, takeBack.calldatas, ethers.ZeroHash, salt]);
    await bundler.run([schemas, s.params.kanonTimelock], [plant, execute]);
    expect((await sr.getSchema(GOVERNANCE_ORG_ID, PLANTED)).status).to.equal(Status.APPROVED);

    const report = await vetVdr({ ...s.params, info });
    expect(report.registered).to.equal(false);
    expect(report.problems.some((x) => x.startsWith(`schemaRegistry ${schemas}: changed in tx 0x`) && x.endsWith("outside the proxy constructor and Kanon proposals"))).to.equal(true);
    expect(report.problems).to.include(`schemaRegistry ${schemas}: the proxy constructor granted GOVERNANCE to ${bundler.address}, expected ${g.timelock}`);
    expect(report.problems.some((x) => x.startsWith(`schemaRegistry ${schemas}: revoked GOVERNANCE from ${bundler.address} outside the proxy constructor and Kanon proposals`))).to.equal(true);
  });

  it("passes the same take-back when a Kanon member executes it on its own", async () => {
    const s = await deployStack();
    const g = await s.vdr.info.governance();
    const [, , , , , , stranger] = await ethers.getSigners();
    const roles = { admin: s.params.kanonTimelock, upgrader: s.params.kanonTimelock, config: s.params.kanonTimelock, governance: g.timelock, pauser: s.params.pauser };
    const uups = async (name: string, args: unknown[]): Promise<string> =>
      (await upgrades.deployProxy(await ethers.getContractFactory(name), args, { kind: "uups" })).getAddress();
    const regs = await s.vdr.info.registries();
    const orgs = await uups("KanonOrgRegistry", [roles, GOVERNANCE_ORG_ID, "Gov"]);
    const dids = await uups("KanonDidRegistry", [roles, orgs]);
    const schemas = await uups("KanonSchemaRegistry", [{ ...roles, governance: stranger.address }, orgs]);
    const credDefs = await uups("KanonCredDefRegistry", [roles, orgs, schemas, dids]);
    const old = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
    const revs = await uups("KanonRevocationRegistry", [roles, orgs, dids, credDefs, (await old.dependencies()).hasher, await old.verifierOf(2), 60]);
    const registries = { orgRegistry: orgs, didRegistry: dids, schemaRegistry: schemas, credDefRegistry: credDefs, revocationRegistry: revs };
    const info = await uups("KanonVdrInfo", [roles, "nyedu", registries, { governor: g.governor, timelock: g.timelock, membership: g.membership }, "https://gov.example/nyedu"]);
    const sr = await ethers.getContractAt("KanonSchemaRegistry", schemas);
    const calls = [sr.interface.encodeFunctionData("grantRole", [GOVERNANCE_ROLE, g.timelock]), sr.interface.encodeFunctionData("revokeRole", [GOVERNANCE_ROLE, stranger.address])];
    await proposeAndExecute(s.kanon.governor, [schemas, schemas], [0n, 0n], calls, "Take back GOVERNANCE", s.members.slice(0, 2));
    expect((await vetVdr({ ...s.params, info })).problems).to.deep.equal([]);
  });

  it("flags a call a bootstrap proposer schedules in the same tx as a public Governor queue (audit stray PoC)", async () => {
    const s = await deployStack();
    const [deployer, m1, m2] = [s.deployer, s.members[0], s.members[1]];
    const bundler = await deployBundler(s.outsider);
    const nonce = await deployer.getNonce("pending");
    const at = {
      membership: getCreateAddress({ from: deployer.address, nonce }),
      timelock: getCreateAddress({ from: deployer.address, nonce: nonce + 1 }),
      governor: getCreateAddress({ from: deployer.address, nonce: nonce + 2 }),
    };
    await ethers.deployContract("KanonMembership", ["M", "M", at.timelock, s.members.map((m) => m.address)], deployer);
    const timelock = await ethers.deployContract("KanonTimelockV2", [60, [at.governor, bundler.address], [ethers.ZeroAddress], ethers.ZeroAddress], deployer);
    const governor = (await ethers.deployContract("KanonGovernor", ["G", at.membership, at.timelock, 1, 5, 51], deployer)) as unknown as KanonGovernor;
    expect(await governor.getAddress()).to.equal(at.governor);

    const roles = { admin: s.params.kanonTimelock, upgrader: s.params.kanonTimelock, config: s.params.kanonTimelock, governance: at.timelock, pauser: s.params.pauser };
    const uups = async (name: string, args: unknown[]): Promise<string> =>
      (await upgrades.deployProxy(await ethers.getContractFactory(name), args, { kind: "uups" })).getAddress();
    const regs = await s.vdr.info.registries();
    const orgs = await uups("KanonOrgRegistry", [roles, GOVERNANCE_ORG_ID, "Gov"]);
    const dids = await uups("KanonDidRegistry", [roles, orgs]);
    const schemas = await uups("KanonSchemaRegistry", [roles, orgs]);
    const credDefs = await uups("KanonCredDefRegistry", [roles, orgs, schemas, dids]);
    const old = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
    const revs = await uups("KanonRevocationRegistry", [roles, orgs, dids, credDefs, (await old.dependencies()).hasher, await old.verifierOf(2), 60]);
    const registries = { orgRegistry: orgs, didRegistry: dids, schemaRegistry: schemas, credDefRegistry: credDefs, revocationRegistry: revs };
    const info = await uups("KanonVdrInfo", [roles, "nyedu", registries, at, "https://gov.example/nyedu"]);

    const proposer = await timelock.PROPOSER_ROLE();
    const removal = await pass(governor, [at.timelock], [timelock.interface.encodeFunctionData("revokeRole", [proposer, bundler.address])], "Remove the bootstrap proposer", [m1, m2]);
    const orgRegistry = await ethers.getContractAt("KanonOrgRegistry", orgs);
    const bomb = orgRegistry.interface.encodeFunctionData("registerOrg", [uuidV4(), s.outsider.address, "Rogue issuer", ALL_CAPS, Status.APPROVED]);
    await bundler.run(
      [at.governor, at.timelock],
      [
        governor.interface.encodeFunctionData("queue", [removal.targets, removal.values, removal.calldatas, removal.descriptionHash]),
        timelock.interface.encodeFunctionData("schedule", [orgs, 0n, bomb, ethers.ZeroHash, ethers.ZeroHash, 60n]),
      ],
    );
    await time.increase(61);
    await governor.execute(removal.targets, removal.values, removal.calldatas, removal.descriptionHash);
    expect(await timelock.hasRole(proposer, bundler.address)).to.equal(false);

    const problems = (await vetVdr({ ...s.params, info })).problems;
    const stray = problems.filter((x) => x.startsWith(`vdrTimelock ${at.timelock}: operation `));
    expect(stray).to.have.length(1);
    expect(stray[0]).to.match(new RegExp(`\\(pending, target ${orgs}, selector ${bomb.slice(0, 10)}\\) was scheduled outside the Governor`));
  });
});
