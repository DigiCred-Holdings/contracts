import { expect } from "chai";
import hre, { ethers } from "hardhat";
import { DEFAULT_GRACE_SECONDS, deployKanon, deployVdr, registerVdrViaKanon } from "../../scripts/v2/deploy";
import {
  CANCUN_PROBE,
  DEV_CHAIN_IDS,
  proposeAndExecute,
  requireDeployableChain,
  requireVerifierAllowed,
} from "../../scripts/v2/lib";
import { roleHolders } from "../../scripts/v2/verify-vdr";
import { KanonDidRegistry, KanonOrgRegistry, KanonRevocationRegistry } from "../../typechain-types";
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
    expect(await revocations.verifierOf(2)).to.equal(await verifier.getAddress());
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

  it("refuses a dev verifier outside DEV_CHAIN_IDS", async () => {
    expect([...DEV_CHAIN_IDS]).to.include(31337n);
    expect([...DEV_CHAIN_IDS]).to.not.include(55055n);
    expect(() => requireVerifierAllowed(true, 31337n)).to.not.throw();
    expect(() => requireVerifierAllowed(true, 55055n)).to.throw(/IS_DEV/);
    expect(() => requireVerifierAllowed(true, 1947n)).to.throw(/IS_DEV/);
    expect(() => requireVerifierAllowed(false, 55055n)).to.not.throw();
  });

  it("takes chain 55055 and refuses a chain without Cancun before deploying anything", async () => {
    const [deployer] = await ethers.getSigners();
    expect(await ethers.provider.call({ data: CANCUN_PROBE })).to.equal(ethers.toBeHex(1n, 32));
    expect(await requireDeployableChain(ethers.provider, deployer.address)).to.equal(31337n);
    const chainWith = (chainId: bigint, call: () => Promise<string>) => ({
      getNetwork: async () => ({ chainId }) as Awaited<ReturnType<typeof ethers.provider.getNetwork>>,
      call,
    });
    const london = async (): Promise<string> => {
      throw new Error("Invalid opcode: 0x5f");
    };
    const probe = (): Promise<string> => ethers.provider.call({ data: CANCUN_PROBE });
    await expect(requireDeployableChain(chainWith(55055n, probe), deployer.address)).to.eventually.equal(55055n);
    await expect(requireDeployableChain(chainWith(55099n, london), deployer.address)).to.be.rejectedWith(/lacks Cancun/);
    await expect(requireDeployableChain(chainWith(55099n, async () => "0x"), deployer.address)).to.be.rejectedWith(/Cancun probe/);
    await expect(requireDeployableChain(chainWith(55099n, probe), deployer.address)).to.eventually.equal(55099n);
  });

  it("names the missing deploy key when the network has no signer", async () => {
    const [, m1, m2, m3, pauser] = await ethers.getSigners();
    const getSigners = ethers.getSigners;
    ethers.getSigners = async () => [];
    try {
      await expect(deployKanon({ ...KANON_TIMING, pauser: pauser.address, members: [m1.address, m2.address, m3.address] })).to.be.rejectedWith(
        "network hardhat has no signer, set its keys with the deploy key first (KANON_55055_KEYS on kanon-55055)",
      );
    } finally {
      ethers.getSigners = getSigners;
    }
  });
});
