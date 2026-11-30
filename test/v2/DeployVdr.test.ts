import { expect } from "chai";
import hre, { ethers } from "hardhat";
import { DEFAULT_GRACE_SECONDS, deployKanon, deployVdr, registerVdrViaKanon } from "../../scripts/v2/deploy";
import {
  CANCUN_PROBE,
  DEV_CHAIN_IDS,
  RETIRED_CHAIN_IDS,
  proposeAndExecute,
  requireDeployableChain,
  requireVerifierAllowed,
} from "../../scripts/v2/lib";
import { roleHolders, vetVdr } from "../../scripts/v2/verify-vdr";
import { KanonDidRegistry, KanonOrgRegistry, KanonRevocationRegistry } from "../../typechain-types";
import { deployMockOrgSource, deployVdrInfo } from "./platformHelpers";
import { ALL_CAPS, Status, deployMockVerifier, minimalDidDoc, uuidV4 } from "./helpers";

const VOTING = { votingDelay: 1, votingPeriod: 5, quorumPercent: 51, timelockDelay: 60 };
const KANON_TIMING = { votingDelay: 1, votingPeriod: 5, timelockDelay: 60 };
const GOVERNANCE_ORG_ID = "0x3f2504e04f8941d39a0c0305e82c3301";

describe("v2 deployVdr", function () {
  before(async function () {
    if (!(await hre.artifacts.artifactExists("KanonOrgRegistry"))) {
      console.log("    skipped: KanonOrgRegistry artifact missing, the v2 registries are not in this tree yet");
      this.skip();
    }
  });

  it("deploys a VDR wired to Kanon and registers it through a Kanon proposal", async () => {
    const [deployer, m1, m2, m3, pauser] = await ethers.getSigners();
    const voters = [m1, m2, m3];
    const members = await Promise.all(voters.map((s) => s.getAddress()));
    const pauserAddr = await pauser.getAddress();
    const verifier = await deployMockVerifier();

    const kanon = await deployKanon({ ...KANON_TIMING, pauser: pauserAddr, members });
    const vdr = await deployVdr({
      ...VOTING,
      kanon,
      name: "wyedu",
      governanceOrgId: GOVERNANCE_ORG_ID,
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members,
      pauser: pauserAddr,
      verifier: await verifier.getAddress(),
    });

    expect(await kanon.resolver.exists("wyedu")).to.equal(false);
    await registerVdrViaKanon(kanon, vdr, "https://meta.example/wyedu", [m1, m2]);
    expect(await kanon.resolver.infoOf("wyedu")).to.equal(await vdr.info.getAddress());
    expect(await kanon.governor["quorumNumerator()"]()).to.equal(50n);

    const info = vdr.info;
    expect(await info.vdrName()).to.equal("wyedu");
    expect(await info.governanceOrgId()).to.equal(GOVERNANCE_ORG_ID);
    const regs = await info.registries();
    expect(regs.orgRegistry).to.equal(await vdr.registries.orgRegistry.getAddress());
    expect(regs.revocationRegistry).to.equal(await vdr.registries.revocationRegistry.getAddress());
    expect((await info.governance()).timelock).to.equal(await vdr.timelock.getAddress());

    const revocations = vdr.registries.revocationRegistry as unknown as KanonRevocationRegistry;
    expect(await revocations.verifierOf(1)).to.equal(await verifier.getAddress());
    expect(await revocations.graceSeconds()).to.equal(BigInt(DEFAULT_GRACE_SECONDS));
    expect(await kanon.hasher.hash([2n, 0n, 0n])).to.equal(
      13234400070188801104792523922697988244748411503422448631147834118387475842488n,
    );

    const kanonTimelock = await kanon.timelock.getAddress();
    const vdrTimelock = await vdr.timelock.getAddress();
    const contracts = [info, ...Object.values(vdr.registries)];
    for (const c of contracts) {
      const ac = await ethers.getContractAt("KanonRegistryBase", await c.getAddress());
      expect(await ac.hasRole(await ac.DEFAULT_ADMIN_ROLE(), kanonTimelock)).to.equal(true);
      expect(await ac.hasRole(await ac.UPGRADER_ROLE(), kanonTimelock)).to.equal(true);
      expect(await ac.hasRole(await ac.CONFIG_ROLE(), kanonTimelock)).to.equal(true);
      expect(await ac.hasRole(await ac.GOVERNANCE_ROLE(), vdrTimelock)).to.equal(true);
      expect(await ac.hasRole(await ac.PAUSER_ROLE(), pauserAddr)).to.equal(true);
      for (const role of [
        await ac.DEFAULT_ADMIN_ROLE(),
        await ac.UPGRADER_ROLE(),
        await ac.CONFIG_ROLE(),
        await ac.GOVERNANCE_ROLE(),
        await ac.PAUSER_ROLE(),
      ]) {
        expect(await ac.hasRole(role, deployer)).to.equal(false);
      }
    }
    expect(await vdr.membership.owner()).to.equal(vdrTimelock);
    expect(await vdr.timelock.hasRole(await vdr.timelock.DEFAULT_ADMIN_ROLE(), deployer)).to.equal(false);
    for (const t of [kanonTimelock, vdrTimelock]) {
      expect((await roleHolders(t)).get(await vdr.timelock.CANCELLER_ROLE()) ?? new Set()).to.have.property("size", 0);
    }

    const orgs = vdr.registries.orgRegistry as unknown as KanonOrgRegistry;
    const dids = vdr.registries.didRegistry as unknown as KanonDidRegistry;
    const [, , , , , adminA, adminB] = await ethers.getSigners();
    const orgA = uuidV4();
    const orgB = uuidV4();
    const orgCall = (id: string, admin: string): string =>
      orgs.interface.encodeFunctionData("registerOrg", [id, admin, "School", ALL_CAPS, Status.APPROVED]);
    const orgsAddr = await orgs.getAddress();
    await proposeAndExecute(
      vdr.governor,
      [orgsAddr, orgsAddr],
      [0n, 0n],
      [orgCall(orgA, adminA.address), orgCall(orgB, adminB.address)],
      "Register two schools",
      voters.slice(0, 2),
    );
    await dids.connect(adminA).registerDid(orgA, minimalDidDoc());
    await dids.connect(adminB).registerDid(orgB, minimalDidDoc());
    expect((await dids.getDid(orgA)).status).to.equal(Status.PENDING);
    expect((await dids.getDid(orgB)).status).to.equal(Status.PENDING);
    await expect(dids.connect(adminA).setDidStatus(orgA, Status.APPROVED)).to.be.revertedWithCustomError(
      dids,
      "AccessControlUnauthorizedAccount",
    );
    const didsAddr = await dids.getAddress();
    const approve = (id: string): string => dids.interface.encodeFunctionData("setDidStatus", [id, Status.APPROVED]);
    await proposeAndExecute(
      vdr.governor,
      [didsAddr, didsAddr],
      [0n, 0n],
      [approve(orgA), approve(orgB)],
      "Approve two DIDs in one proposal",
      voters.slice(0, 2),
    );
    expect((await dids.getDid(orgA)).status).to.equal(Status.APPROVED);
    expect((await dids.getDid(orgB)).status).to.equal(Status.APPROVED);
  });

  it("verify-vdr passes a deployVdr stack and flags one an outsider controls", async () => {
    const [, m1, m2, outsider, pauser, m3] = await ethers.getSigners();
    const verifier = await deployMockVerifier();
    const kanon = await deployKanon({ ...KANON_TIMING, pauser: pauser.address, members: [m1.address, m2.address, m3.address] });
    const vdr = await deployVdr({
      ...VOTING,
      kanon,
      name: "wyedu",
      governanceOrgId: GOVERNANCE_ORG_ID,
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members: [m1.address, m2.address, m3.address],
      pauser: pauser.address,
      verifier: await verifier.getAddress(),
    });
    const kanonTimelock = await kanon.timelock.getAddress();
    expect(await vetVdr({ info: await vdr.info.getAddress(), kanonTimelock, pauser: pauser.address })).to.deep.equal([]);

    const o = outsider.address;
    const all = { admin: o, upgrader: o, config: o, governance: o, pauser: o };
    const rogue = await deployVdrInfo("rogue", all, await (await deployMockOrgSource()).getAddress());
    const problems = await vetVdr({ info: await rogue.getAddress(), kanonTimelock, pauser: pauser.address });
    expect(problems.some((x) => /^info .*DEFAULT_ADMIN held by \[0x/.test(x) && x.includes(outsider.address))).to.equal(true);
    expect(problems.some((x) => /^info .*UPGRADER held by/.test(x))).to.equal(true);
    expect(problems.some((x) => /^revocationRegistry .*not an ERC-1967 proxy/.test(x))).to.equal(true);
    expect(problems.some((x) => /no verifier/.test(x))).to.equal(true);

    const asUpgrader = await ethers.getContractAt("KanonRegistryBase", await vdr.registries.schemaRegistry.getAddress());
    const other = await ethers.deployContract("KanonOrgRegistry");
    await ethers.provider.send("hardhat_impersonateAccount", [kanonTimelock]);
    await ethers.provider.send("hardhat_setBalance", [kanonTimelock, "0x56BC75E2D63100000"]);
    const timelockSigner = await ethers.getSigner(kanonTimelock);
    await asUpgrader.connect(timelockSigner).upgradeToAndCall(await other.getAddress(), "0x");
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [kanonTimelock]);
    const swapped = await vetVdr({ info: await vdr.info.getAddress(), kanonTimelock, pauser: pauser.address });
    expect(swapped).to.have.length(1);
    expect(swapped[0]).to.match(/^schemaRegistry .*is not the audited .*KanonSchemaRegistry build/);
  });

  it("verify-vdr flags a VDR timelock with a canceller, an extra proposer or a foreign Governor", async () => {
    const [, m1, m2, outsider, pauser, m3] = await ethers.getSigners();
    const verifier = await deployMockVerifier();
    const kanon = await deployKanon({ ...KANON_TIMING, pauser: pauser.address, members: [m1.address, m2.address, m3.address] });
    const vdr = await deployVdr({
      ...VOTING,
      kanon,
      name: "wyedu",
      governanceOrgId: GOVERNANCE_ORG_ID,
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members: [m1.address, m2.address, m3.address],
      pauser: pauser.address,
      verifier: await verifier.getAddress(),
    });
    const kanonTimelock = await kanon.timelock.getAddress();
    const infoAddress = await vdr.info.getAddress();
    const vetAt = (): Promise<string[]> => vetVdr({ info: infoAddress, kanonTimelock, pauser: pauser.address });
    expect(await vetAt()).to.deep.equal([]);

    const vdrTimelock = await vdr.timelock.getAddress();
    await ethers.provider.send("hardhat_impersonateAccount", [vdrTimelock]);
    await ethers.provider.send("hardhat_setBalance", [vdrTimelock, "0x56BC75E2D63100000"]);
    const asTimelock = vdr.timelock.connect(await ethers.getSigner(vdrTimelock));
    await asTimelock.grantRole(await vdr.timelock.CANCELLER_ROLE(), outsider.address);
    let problems = await vetAt();
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^vdrTimelock .*CANCELLER held by \[0x/);
    expect(problems[0]).to.include(outsider.address);

    await asTimelock.revokeRole(await vdr.timelock.CANCELLER_ROLE(), outsider.address);
    await asTimelock.grantRole(await vdr.timelock.PROPOSER_ROLE(), outsider.address);
    problems = await vetAt();
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^vdrTimelock .*PROPOSER held by/);
    await asTimelock.revokeRole(await vdr.timelock.PROPOSER_ROLE(), outsider.address);

    await asTimelock.grantRole(await vdr.timelock.EXECUTOR_ROLE(), outsider.address);
    problems = await vetAt();
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^vdrTimelock .*EXECUTOR held by/);
    expect(problems[0]).to.include(outsider.address);
    await asTimelock.revokeRole(await vdr.timelock.EXECUTOR_ROLE(), outsider.address);

    await asTimelock.grantRole(await vdr.timelock.DEFAULT_ADMIN_ROLE(), outsider.address);
    problems = await vetAt();
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^vdrTimelock .*DEFAULT_ADMIN held by/);
    expect(problems[0]).to.include(outsider.address);
    await asTimelock.revokeRole(await vdr.timelock.DEFAULT_ADMIN_ROLE(), outsider.address);
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [vdrTimelock]);
    expect(await vetAt()).to.deep.equal([]);

    const o = outsider.address;
    const rogue = await deployVdrInfo("rogue", { admin: o, upgrader: o, config: o, governance: o, pauser: o }, await (await deployMockOrgSource()).getAddress());
    problems = await vetVdr({ info: await rogue.getAddress(), kanonTimelock, pauser: pauser.address });
    expect(problems.some((x) => /^vdrGovernor .*not the audited .*KanonGovernor build/.test(x))).to.equal(true);
  });

  it("verify-vdr flags a timelock call scheduled outside the Governor even after the role is gone", async () => {
    const [, m1, m2, outsider, pauser, m3] = await ethers.getSigners();
    const verifier = await deployMockVerifier();
    const kanon = await deployKanon({ ...KANON_TIMING, pauser: pauser.address, members: [m1.address, m2.address, m3.address] });
    const vdr = await deployVdr({
      ...VOTING,
      kanon,
      name: "wyedu",
      governanceOrgId: GOVERNANCE_ORG_ID,
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members: [m1.address, m2.address, m3.address],
      pauser: pauser.address,
      verifier: await verifier.getAddress(),
    });
    const kanonTimelock = await kanon.timelock.getAddress();
    const vetAt = (): Promise<string[]> => vetVdr({ info: infoAddress, kanonTimelock, pauser: pauser.address });
    const infoAddress = await vdr.info.getAddress();
    const orgs = vdr.registries.orgRegistry as unknown as KanonOrgRegistry;
    const orgsAddr = await orgs.getAddress();
    await proposeAndExecute(
      vdr.governor,
      [orgsAddr],
      [0n],
      [orgs.interface.encodeFunctionData("registerOrg", [uuidV4(), m1.address, "School", ALL_CAPS, Status.APPROVED])],
      "Register a school",
      [m1, m2],
    );
    expect(await vetAt()).to.deep.equal([]);

    const vdrTimelock = await vdr.timelock.getAddress();
    const proposer = await vdr.timelock.PROPOSER_ROLE();
    await ethers.provider.send("hardhat_impersonateAccount", [vdrTimelock]);
    await ethers.provider.send("hardhat_setBalance", [vdrTimelock, "0x56BC75E2D63100000"]);
    const asTimelock = vdr.timelock.connect(await ethers.getSigner(vdrTimelock));
    await asTimelock.grantRole(proposer, outsider.address);
    const bomb = vdr.timelock.interface.encodeFunctionData("grantRole", [proposer, outsider.address]);
    await vdr.timelock.connect(outsider).schedule(vdrTimelock, 0n, bomb, ethers.ZeroHash, ethers.ZeroHash, 3600n);
    await asTimelock.revokeRole(proposer, outsider.address);
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [vdrTimelock]);

    const problems = await vetAt();
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^vdrTimelock .*operation 0x[0-9a-f]{64} \(pending, target .*selector 0x2f2ff15d\) was scheduled outside the Governor/);
  });

  it("verify-vdr flags a foreign VDR timelock and a Governor wired to another timelock or membership", async () => {
    const [deployer, m1, m2, m3, pauser] = await ethers.getSigners();
    const verifier = await deployMockVerifier();
    const kanon = await deployKanon({ ...KANON_TIMING, pauser: pauser.address, members: [m1.address, m2.address, m3.address] });
    const vdr = await deployVdr({
      ...VOTING,
      kanon,
      name: "wyedu",
      governanceOrgId: GOVERNANCE_ORG_ID,
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members: [m1.address, m2.address, m3.address],
      pauser: pauser.address,
      verifier: await verifier.getAddress(),
    });
    const kanonTimelock = await kanon.timelock.getAddress();
    const infoAddress = await vdr.info.getAddress();
    const governor = await vdr.governor.getAddress();
    const timelock = await vdr.timelock.getAddress();
    const membership = await vdr.membership.getAddress();
    await ethers.provider.send("hardhat_impersonateAccount", [kanonTimelock]);
    await ethers.provider.send("hardhat_setBalance", [kanonTimelock, "0x56BC75E2D63100000"]);
    const asConfig = vdr.info.connect(await ethers.getSigner(kanonTimelock));
    const vetWith = async (g: { governor: string; timelock: string; membership: string }): Promise<string[]> => {
      await asConfig.setGovernance(g);
      return vetVdr({ info: infoAddress, kanonTimelock, pauser: pauser.address });
    };

    const hostile = await ethers.deployContract("TimelockController", [60, [], [ethers.ZeroAddress], deployer.address]);
    const hostileAddress = await hostile.getAddress();
    await hostile.grantRole(await hostile.PROPOSER_ROLE(), governor);
    await hostile.renounceRole(await hostile.DEFAULT_ADMIN_ROLE(), deployer.address);
    let problems = await vetWith({ governor, timelock: hostileAddress, membership });
    expect(problems.filter((x) => x.startsWith("vdr"))).to.deep.equal([
      `vdrTimelock ${hostileAddress}: not the audited contracts/governance/KanonTimelock.sol:KanonTimelock build`,
      `vdrMembership ${membership}: owner() is ${timelock}, expected ${hostileAddress}`,
      `vdrGovernor ${governor}: timelock() is ${timelock}, expected ${hostileAddress}`,
    ]);

    const instant = await ethers.deployContract("KanonTimelock", [0, [], [ethers.ZeroAddress], ethers.ZeroAddress]);
    problems = await vetWith({ governor, timelock: await instant.getAddress(), membership });
    expect(problems.some((x) => /^vdrTimelock .*getMinDelay\(\) is 0/.test(x))).to.equal(true);

    const otherTimelock = await ethers.deployContract("KanonTimelock", [60, [], [ethers.ZeroAddress], ethers.ZeroAddress]);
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

    const eoaOwned = await ethers.deployContract("KanonMembership", ["m", "M", deployer.address, []]);
    const eoaOwnedAddress = await eoaOwned.getAddress();
    for (const m of [m1, m2]) await eoaOwned.mint(m.address);
    const onEoaOwned = await ethers.deployContract("KanonGovernor", ["g", eoaOwnedAddress, timelock, 1, 5, 51]);
    problems = await vetWith({ governor: await onEoaOwned.getAddress(), timelock, membership: eoaOwnedAddress });
    expect(problems.filter((x) => x.startsWith("vdrMembership"))).to.deep.equal([
      `vdrMembership ${eoaOwnedAddress}: owner() is ${deployer.address}, expected ${timelock}`,
      `vdrMembership ${eoaOwnedAddress}: 2 members, expected at least 3`,
    ]);

    const pending = await ethers.deployContract("KanonMembership", ["m", "M", timelock, [m1.address, m2.address, m3.address]]);
    const pendingAddress = await pending.getAddress();
    await ethers.provider.send("hardhat_impersonateAccount", [timelock]);
    await ethers.provider.send("hardhat_setBalance", [timelock, "0x56BC75E2D63100000"]);
    await pending.connect(await ethers.getSigner(timelock)).transferOwnership(deployer.address);
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [timelock]);
    const onPending = await ethers.deployContract("KanonGovernor", ["g", pendingAddress, timelock, 1, 5, 51]);
    problems = await vetWith({ governor: await onPending.getAddress(), timelock, membership: pendingAddress });
    expect(problems.filter((x) => x.startsWith("vdrMembership"))).to.deep.equal([
      `vdrMembership ${pendingAddress}: pendingOwner() is ${deployer.address}, expected none`,
    ]);

    expect(await vetWith({ governor, timelock, membership })).to.deep.equal([]);
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [kanonTimelock]);
  });

  it("refuses a dev verifier outside DEV_CHAIN_IDS", async () => {
    expect([...DEV_CHAIN_IDS]).to.include(31337n);
    expect([...DEV_CHAIN_IDS]).to.not.include(55055n);
    expect(() => requireVerifierAllowed(true, 31337n)).to.not.throw();
    expect(() => requireVerifierAllowed(true, 55055n)).to.throw(/IS_DEV/);
    expect(() => requireVerifierAllowed(true, 1947n)).to.throw(/IS_DEV/);
    expect(() => requireVerifierAllowed(false, 55055n)).to.not.throw();
  });

  it("refuses the retired chain id and a chain without Cancun before deploying anything", async () => {
    expect([...RETIRED_CHAIN_IDS]).to.include(55055n);
    expect(await ethers.provider.call({ data: CANCUN_PROBE })).to.equal(ethers.toBeHex(1n, 32));
    expect(await requireDeployableChain(ethers.provider)).to.equal(31337n);
    const chainWith = (chainId: bigint, call: () => Promise<string>) => ({
      getNetwork: async () => ({ chainId }) as Awaited<ReturnType<typeof ethers.provider.getNetwork>>,
      call,
    });
    const london = async (): Promise<string> => {
      throw new Error("Invalid opcode: 0x5f");
    };
    await expect(requireDeployableChain(chainWith(55055n, () => ethers.provider.call({ data: CANCUN_PROBE })))).to.be.rejectedWith(
      /retired v1 chain id/,
    );
    await expect(requireDeployableChain(chainWith(55099n, london))).to.be.rejectedWith(/lacks Cancun/);
    await expect(requireDeployableChain(chainWith(55099n, async () => "0x"))).to.be.rejectedWith(/Cancun probe/);
    await expect(requireDeployableChain(chainWith(55099n, () => ethers.provider.call({ data: CANCUN_PROBE })))).to.eventually.equal(
      55099n,
    );
  });
});
