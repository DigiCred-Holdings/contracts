import { expect } from "chai";
import { ethers } from "hardhat";
import { mine } from "@nomicfoundation/hardhat-network-helpers";
import { ZeroAddress } from "ethers";
import { deployKanon } from "../../scripts/v2/deploy";
import { GOVERNANCE_POLICY, roleHolders, vetGovernance } from "../../scripts/v2/verify-vdr";

// KANON_VET_FROM_BLOCK comes from the deployment file the deployer wrote. A hostile deployer could name a block after
// the creation of a timelock it holds an admin role on, so the window must never hide a contract's start.

describe("v2 verify from a block", () => {
  it("fails a timelock created before the block, whose admin grant the window would hide", async () => {
    const [, m1, m2, m3, hostile] = await ethers.getSigners();
    const timelock = await ethers.deployContract("KanonTimelockV2", [60, [hostile.address], [hostile.address], hostile.address]);
    await mine(3);
    const fromBlock = await ethers.provider.getBlockNumber();
    const membership = await ethers.deployContract("KanonMembership", ["Kanon Membership", "KANON", timelock, [m1.address, m2.address, m3.address]]);
    const governor = await ethers.deployContract("KanonGovernor", ["Kanon Governor", membership, timelock, 1, 5, 50]);
    const self = await timelock.getAddress();
    const [admin, proposer, executor] = [await timelock.DEFAULT_ADMIN_ROLE(), await timelock.PROPOSER_ROLE(), await timelock.EXECUTOR_ROLE()];
    const t = timelock.connect(hostile);
    await t.revokeRole(admin, self);
    await t.grantRole(admin, self);
    await t.grantRole(proposer, governor);
    await t.revokeRole(proposer, hostile.address);
    await t.grantRole(executor, ZeroAddress);
    await t.revokeRole(executor, hostile.address);

    // the window shows exactly the expected roles, while the hostile key still holds DEFAULT_ADMIN
    expect(await timelock.hasRole(admin, hostile.address)).to.equal(true);
    expect([...((await roleHolders(self, fromBlock)).get(admin) ?? [])]).to.deep.equal([self]);

    const g = { governor: await governor.getAddress(), timelock: self, membership: await membership.getAddress() };
    const problems = await vetGovernance(g, "kanon", GOVERNANCE_POLICY, fromBlock);
    const late = `kanonTimelock ${self}: its first event since block ${fromBlock} is not from its constructor`;
    expect(problems.filter((p) => p.startsWith(late))).to.have.length(1);
    expect(problems.filter((p) => p.startsWith(`kanonTimelock ${self}: ${hostile.address} `))).to.have.length(6);
    expect(problems).to.have.length(7);

    const fromZero = await vetGovernance(g, "kanon", GOVERNANCE_POLICY, 0);
    expect(fromZero).to.include(`kanonTimelock ${self}: DEFAULT_ADMIN held by [${[self, hostile.address].sort().join(", ")}], expected [${self}]`);
  });

  it("fails a Governor or membership created before the block", async () => {
    const [deployer, m1, m2, m3] = await ethers.getSigners();
    const members = [m1.address, m2.address, m3.address];
    const nonce = await deployer.getNonce();
    const predictedTimelock = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 1 });
    const predictedGovernor = ethers.getCreateAddress({ from: deployer.address, nonce: nonce + 2 });
    const membership = await ethers.deployContract("KanonMembership", ["Kanon Membership", "KANON", predictedTimelock, members]);
    await mine(3);
    const fromBlock = await ethers.provider.getBlockNumber();
    const timelock = await ethers.deployContract("KanonTimelockV2", [60, [predictedGovernor], [ZeroAddress], ZeroAddress]);
    const governor = await ethers.deployContract("KanonGovernor", ["Kanon Governor", membership, timelock, 1, 5, 50]);
    const g = { governor: await governor.getAddress(), timelock: await timelock.getAddress(), membership: await membership.getAddress() };
    expect(await vetGovernance(g, "vdr", GOVERNANCE_POLICY, 0)).to.deep.equal([]);
    expect(await vetGovernance(g, "vdr", GOVERNANCE_POLICY, fromBlock)).to.deep.equal([
      `vdrMembership ${g.membership}: no event since block ${fromBlock}, so it was created before block ${fromBlock} and its earlier events are not checked. Check from block 0`,
    ]);
  });

  it("passes a deployKanon root from the block before it, and from block 0", async () => {
    const [, m1, m2, m3, pauser] = await ethers.getSigners();
    const fromBlock = await ethers.provider.getBlockNumber();
    const kanon = await deployKanon({ votingDelay: 1, votingPeriod: 5, timelockDelay: 60, pauser: pauser.address, members: [m1.address, m2.address, m3.address] });
    const g = { governor: await kanon.governor.getAddress(), timelock: await kanon.timelock.getAddress(), membership: await kanon.membership.getAddress() };
    expect(await vetGovernance(g, "kanon", GOVERNANCE_POLICY, fromBlock)).to.deep.equal([]);
    expect(await vetGovernance(g, "kanon", GOVERNANCE_POLICY, 0)).to.deep.equal([]);
  });
});
