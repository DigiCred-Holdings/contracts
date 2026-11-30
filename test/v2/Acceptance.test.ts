import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, mine, time } from "@nomicfoundation/hardhat-network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { KanonDeployment, VdrDeployment, deployKanon, deployVdr } from "../../scripts/v2/deploy";
import { proposeAndExecute, withProposer } from "../../scripts/v2/lib";
import { KanonDidRegistry, KanonOrgRegistry } from "../../typechain-types";
import { ALL_CAPS, Status, deployMockVerifier, minimalDidDoc, uuidV4 } from "./helpers";

const VOTING = { votingDelay: 1, votingPeriod: 5, quorumPercent: 51, timelockDelay: 60 };
const AGAINST = 0;
const FOR = 1;
const SUCCEEDED = 4n;
const EXECUTED = 7n;

interface Fixture {
  kanon: KanonDeployment;
  a: VdrDeployment;
  b: VdrDeployment;
  members: HardhatEthersSigner[];
  pauser: HardhatEthersSigner;
  outsider: HardhatEthersSigner;
}

async function twoVdrs(): Promise<Fixture> {
  const [, m1, m2, m3, pauser, outsider] = await ethers.getSigners();
  const members = [m1, m2, m3];
  const addresses = members.map((m) => m.address);
  const kanon = await deployKanon({ ...VOTING, pauser: pauser.address, members: addresses });
  const verifier = await (await deployMockVerifier()).getAddress();
  const vdr = (name: string, orgId: string): Promise<VdrDeployment> =>
    deployVdr({
      ...VOTING,
      kanon,
      name,
      governanceOrgId: orgId,
      governanceOrgName: `${name} governance`,
      endpoint: `https://governance.${name}.example`,
      members: addresses,
      pauser: pauser.address,
      verifier,
    });
  const a = await vdr("wyedu", uuidV4());
  const b = await vdr("ncedu", uuidV4());
  return { kanon, a, b, members, pauser, outsider };
}

interface Call {
  targets: string[];
  values: bigint[];
  calldatas: string[];
  description: string;
}

async function registerOrgCall(v: VdrDeployment, admin: string, description: string, proposer: HardhatEthersSigner): Promise<Call> {
  const orgs = v.registries.orgRegistry as unknown as KanonOrgRegistry;
  return {
    targets: [await orgs.getAddress()],
    values: [0n],
    calldatas: [orgs.interface.encodeFunctionData("registerOrg", [uuidV4(), admin, "School", ALL_CAPS, Status.APPROVED])],
    description: withProposer(description, proposer.address),
  };
}

async function proposeAndVote(v: VdrDeployment, c: Call, proposer: HardhatEthersSigner, votes: [HardhatEthersSigner, number][]): Promise<bigint> {
  await v.governor.connect(proposer).propose(c.targets, c.values, c.calldatas, c.description);
  const id = await v.governor.hashProposal(c.targets, c.values, c.calldatas, ethers.id(c.description));
  await mine(VOTING.votingDelay + 1);
  for (const [voter, support] of votes) await v.governor.connect(voter).castVote(id, support);
  await mine(VOTING.votingPeriod + 1);
  return id;
}

describe("v2 acceptance tests", () => {
  it("AT-003: one VDR's governance cannot change another VDR's records", async () => {
    const { a, b, members } = await loadFixture(twoVdrs);
    const bOrgs = b.registries.orgRegistry as unknown as KanonOrgRegistry;
    const call = await registerOrgCall(b, members[0].address, "wyedu writes into ncedu", members[0]);
    await expect(proposeAndExecute(a.governor, call.targets, call.values, call.calldatas, call.description, members.slice(0, 2)))
      .to.be.revertedWithCustomError(bOrgs, "AccessControlUnauthorizedAccount")
      .withArgs(await a.timelock.getAddress(), await bOrgs.GOVERNANCE_ROLE());
    await expect(
      bOrgs.connect(members[0]).registerOrg(uuidV4(), members[0].address, "School", ALL_CAPS, Status.APPROVED),
    ).to.be.revertedWithCustomError(bOrgs, "AccessControlUnauthorizedAccount");

    const own = await registerOrgCall(b, members[0].address, "ncedu registers its own school", members[0]);
    await proposeAndExecute(b.governor, own.targets, own.values, own.calldatas, own.description, members.slice(0, 2));
    expect(await bOrgs.orgOf(members[0].address)).to.not.equal("0x" + "00".repeat(16));
  });

  it("AT-015: nobody cancels a queued proposal, a pause holds it back and any account executes it after unpause", async () => {
    const { a, members, pauser, outsider } = await loadFixture(twoVdrs);
    const orgs = a.registries.orgRegistry as unknown as KanonOrgRegistry;
    const call = await registerOrgCall(a, outsider.address, "Register a school while paused", members[0]);
    const id = await proposeAndVote(a, call, members[0], [
      [members[0], FOR],
      [members[1], FOR],
    ]);
    const hash = ethers.id(call.description);
    await a.governor.queue(call.targets, call.values, call.calldatas, hash);
    await expect(a.governor.connect(members[0]).cancel(call.targets, call.values, call.calldatas, hash)).to.be.revertedWithCustomError(
      a.governor,
      "GovernorUnableToCancel",
    );
    const scheduled = await a.timelock.queryFilter(a.timelock.filters.CallScheduled(), 0);
    const opId = scheduled[scheduled.length - 1].args.id;
    expect(await a.timelock.isOperationPending(opId)).to.equal(true);
    for (const who of [...members, pauser, outsider]) {
      await expect(a.timelock.connect(who).cancel(opId)).to.be.revertedWithCustomError(a.timelock, "AccessControlUnauthorizedAccount");
    }

    await orgs.connect(pauser).pause();
    await time.increase(VOTING.timelockDelay + 1);
    await expect(a.governor.connect(outsider).execute(call.targets, call.values, call.calldatas, hash)).to.be.revertedWithCustomError(
      orgs,
      "EnforcedPause",
    );
    await orgs.connect(pauser).unpause();
    await a.governor.connect(outsider).execute(call.targets, call.values, call.calldatas, hash);
    expect(await a.governor.state(id)).to.equal(EXECUTED);
    expect(await orgs.orgOf(outsider.address)).to.not.equal("0x" + "00".repeat(16));
  });

  it("AT-016: a revert proposal passes over the original proposer's AGAINST vote and both stay on record", async () => {
    const { a, members } = await loadFixture(twoVdrs);
    const dids = a.registries.didRegistry as unknown as KanonDidRegistry;
    const target = await dids.getAddress();
    const change: Call = {
      targets: [target],
      values: [0n],
      calldatas: [dids.interface.encodeFunctionData("setDidApprovalRequired", [false])],
      description: withProposer("Approve new DIDs at once", members[0].address),
    };
    const first = await proposeAndVote(a, change, members[0], [
      [members[0], FOR],
      [members[1], FOR],
    ]);
    await a.governor.queue(change.targets, change.values, change.calldatas, ethers.id(change.description));
    await time.increase(VOTING.timelockDelay + 1);
    await a.governor.execute(change.targets, change.values, change.calldatas, ethers.id(change.description));
    expect(await dids.didApprovalRequired()).to.equal(false);

    const revert: Call = {
      targets: [target],
      values: [0n],
      calldatas: [dids.interface.encodeFunctionData("setDidApprovalRequired", [true])],
      description: withProposer("Revert: new DIDs start PENDING again", members[1].address),
    };
    const second = await proposeAndVote(a, revert, members[1], [
      [members[0], AGAINST],
      [members[1], FOR],
      [members[2], FOR],
    ]);
    expect(await a.governor.state(second)).to.equal(SUCCEEDED);
    await a.governor.queue(revert.targets, revert.values, revert.calldatas, ethers.id(revert.description));
    await time.increase(VOTING.timelockDelay + 1);
    await a.governor.execute(revert.targets, revert.values, revert.calldatas, ethers.id(revert.description));
    expect(await dids.didApprovalRequired()).to.equal(true);
    expect(await a.governor.state(first)).to.equal(EXECUTED);
    expect(await a.governor.state(second)).to.equal(EXECUTED);
    const executed = await a.governor.queryFilter(a.governor.filters.ProposalExecuted(), 0);
    expect(executed.map((e) => e.args.proposalId)).to.include.members([first, second]);
  });

  it("SCH-007: the governance org registers and approves its own DID by a VDR proposal", async () => {
    const { a, members } = await loadFixture(twoVdrs);
    const dids = a.registries.didRegistry as unknown as KanonDidRegistry;
    const orgs = a.registries.orgRegistry as unknown as KanonOrgRegistry;
    const governanceOrgId = await orgs.governanceOrgId();
    expect(await orgs.isAdmin(governanceOrgId, await a.timelock.getAddress())).to.equal(true);
    await expect(dids.connect(members[0]).registerDid(governanceOrgId, minimalDidDoc())).to.be.revertedWithCustomError(dids, "NotOrgAdmin");
    const target = await dids.getAddress();
    await proposeAndExecute(
      a.governor,
      [target, target],
      [0n, 0n],
      [
        dids.interface.encodeFunctionData("registerDid", [governanceOrgId, minimalDidDoc()]),
        dids.interface.encodeFunctionData("setDidStatus", [governanceOrgId, Status.APPROVED]),
      ],
      "Register and approve the governance org DID",
      members.slice(0, 2),
    );
    expect(await dids.stateOf(governanceOrgId)).to.deep.equal([BigInt(Status.APPROVED), BigInt(Status.APPROVED)]);
  });
});
