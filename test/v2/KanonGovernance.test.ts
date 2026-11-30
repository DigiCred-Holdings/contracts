import { expect } from "chai";
import hre, { ethers, network } from "hardhat";
import { loadFixture, mine } from "@nomicfoundation/hardhat-network-helpers";
import { Signer } from "ethers";
import { KanonMembership } from "../../typechain-types";
import { KANON_QUORUM_PERCENT, KanonDeployment, deployKanon } from "../../scripts/v2/deploy";
import { DEV_CHAIN_IDS, chainKind, deployGovernance, proposeAndExecute } from "../../scripts/v2/lib";
import { deployMockOrgSource, deployVdrInfo, roleAddresses } from "./platformHelpers";
import { roleHolders } from "../../scripts/v2/verify-vdr";

const VOTING = { votingDelay: 2, votingPeriod: 10, quorumPercent: 60, timelockDelay: 3600 };
const CANCELED = 2n;
const DEFEATED = 3n;

describe("v2 KanonMembership", () => {
  async function membershipFixture(): Promise<{ membership: KanonMembership; owner: Signer; a: Signer; b: Signer }> {
    const [owner, a, b] = await ethers.getSigners();
    const membership = (await ethers.deployContract("KanonMembership", [
      "Kanon Membership",
      "KANON",
      await owner.getAddress(),
    ])) as unknown as KanonMembership;
    return { membership, owner, a, b };
  }

  it("mints sequential ids from 1 and self-delegates", async () => {
    const { membership, a, b } = await loadFixture(membershipFixture);
    await expect(membership.mint(a)).to.emit(membership, "DelegateChanged");
    await membership.mint(b);
    expect(await membership.ownerOf(1)).to.equal(await a.getAddress());
    expect(await membership.ownerOf(2)).to.equal(await b.getAddress());
    expect(await membership.delegates(a)).to.equal(await a.getAddress());
    expect(await membership.getVotes(a)).to.equal(1n);
    expect(await membership.getVotes(b)).to.equal(1n);
    expect(await membership.clock()).to.equal(BigInt(await ethers.provider.getBlockNumber()));
    expect(await membership.CLOCK_MODE()).to.equal("mode=blocknumber&from=default");
  });

  it("refuses delegation to another address, before and after mint and by signature", async () => {
    const { membership, owner, a, b } = await loadFixture(membershipFixture);
    await expect(membership.connect(a).delegate(b)).to.be.revertedWithCustomError(membership, "SelfDelegationOnly");
    await membership.mint(a);
    for (const to of [b, ethers.ZeroAddress]) {
      await expect(membership.connect(a).delegate(to)).to.be.revertedWithCustomError(membership, "SelfDelegationOnly");
    }
    const delegatee = await b.getAddress();
    const nonce = await membership.nonces(a);
    const expiry = BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 3600n;
    const { chainId } = await ethers.provider.getNetwork();
    const sig = ethers.Signature.from(
      await a.signTypedData(
        { name: "Kanon Membership", version: "1", chainId, verifyingContract: await membership.getAddress() },
        { Delegation: [{ name: "delegatee", type: "address" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] },
        { delegatee, nonce, expiry },
      ),
    );
    await expect(membership.connect(owner).delegateBySig(delegatee, nonce, expiry, sig.v, sig.r, sig.s)).to.be.revertedWithCustomError(
      membership,
      "SelfDelegationOnly",
    );
    expect(await membership.delegates(a)).to.equal(await a.getAddress());
    expect(await membership.getVotes(a)).to.equal(1n);
    expect(await membership.getVotes(b)).to.equal(0n);
    await membership.connect(a).delegate(a);
    await membership.burn(1);
    expect(await membership.getVotes(a)).to.equal(0n);
    await membership.mint(a);
    expect(await membership.getVotes(a)).to.equal(1n);
  });

  it("allows one token per address", async () => {
    const { membership, a } = await loadFixture(membershipFixture);
    await membership.mint(a);
    await expect(membership.mint(a))
      .to.be.revertedWithCustomError(membership, "AlreadyMember")
      .withArgs(await a.getAddress());
  });

  it("is non-transferable", async () => {
    const { membership, a, b } = await loadFixture(membershipFixture);
    await membership.mint(a);
    await expect(membership.connect(a).transferFrom(a, b, 1)).to.be.revertedWithCustomError(
      membership,
      "NonTransferable",
    );
    await expect(
      membership.connect(a)["safeTransferFrom(address,address,uint256)"](a, b, 1),
    ).to.be.revertedWithCustomError(membership, "NonTransferable");
    await membership.connect(a).approve(b, 1);
    await expect(membership.connect(b).transferFrom(a, b, 1)).to.be.revertedWithCustomError(
      membership,
      "NonTransferable",
    );
  });

  it("only the owner mints and burns, burn removes the vote", async () => {
    const { membership, a, b } = await loadFixture(membershipFixture);
    await expect(membership.connect(a).mint(a))
      .to.be.revertedWithCustomError(membership, "OwnableUnauthorizedAccount")
      .withArgs(await a.getAddress());
    await membership.mint(a);
    await expect(membership.connect(a).burn(1)).to.be.revertedWithCustomError(
      membership,
      "OwnableUnauthorizedAccount",
    );
    await expect(membership.connect(b).burn(1)).to.be.revertedWithCustomError(
      membership,
      "OwnableUnauthorizedAccount",
    );
    await membership.burn(1);
    expect(await membership.balanceOf(a)).to.equal(0n);
    expect(await membership.getVotes(a)).to.equal(0n);
    await membership.mint(a);
    expect(await membership.ownerOf(2)).to.equal(await a.getAddress());
    expect(await membership.getVotes(a)).to.equal(1n);
  });
});

describe("v2 Kanon governance", () => {
  interface Fixture {
    kanon: KanonDeployment;
    deployer: Signer;
    members: Signer[];
    pauser: Signer;
    outsider: Signer;
  }

  async function kanonFixture(): Promise<Fixture> {
    const [deployer, m1, m2, m3, m4, m5, pauser, outsider] = await ethers.getSigners();
    const members = [m1, m2, m3, m4, m5];
    const kanon = await deployKanon({
      ...VOTING,
      pauser: await pauser.getAddress(),
      members: await Promise.all(members.map((m) => m.getAddress())),
    });
    return { kanon, deployer, members, pauser, outsider };
  }

  async function registerCall(
    kanon: KanonDeployment,
    name: string,
  ): Promise<{ targets: string[]; values: bigint[]; calldatas: string[] }> {
    const [admin] = await ethers.getSigners();
    const roles = await roleAddresses({ admin, upgrader: admin, config: admin, governance: admin, pauser: admin });
    const info = await deployVdrInfo(name, roles, await (await deployMockOrgSource()).getAddress());
    return {
      targets: [await kanon.resolver.getAddress()],
      values: [0n],
      calldatas: [kanon.resolver.interface.encodeFunctionData("registerVdr", [name, await info.getAddress(), ""])],
    };
  }

  it("leaves the deployer with no roles", async () => {
    const { kanon, deployer, pauser } = await loadFixture(kanonFixture);
    const { resolver, timelock, membership, governor } = kanon;
    const timelockAddr = await timelock.getAddress();
    const governorAddr = await governor.getAddress();

    for (const role of [
      await resolver.DEFAULT_ADMIN_ROLE(),
      await resolver.REGISTRAR_ROLE(),
      await resolver.UPGRADER_ROLE(),
      await resolver.PAUSER_ROLE(),
    ]) {
      expect(await resolver.hasRole(role, deployer)).to.equal(false);
    }
    expect(await resolver.hasRole(await resolver.DEFAULT_ADMIN_ROLE(), timelockAddr)).to.equal(true);
    expect(await resolver.hasRole(await resolver.REGISTRAR_ROLE(), timelockAddr)).to.equal(true);
    expect(await resolver.hasRole(await resolver.UPGRADER_ROLE(), timelockAddr)).to.equal(true);
    expect(await resolver.hasRole(await resolver.PAUSER_ROLE(), pauser)).to.equal(true);

    for (const role of [
      await timelock.DEFAULT_ADMIN_ROLE(),
      await timelock.PROPOSER_ROLE(),
      await timelock.CANCELLER_ROLE(),
      await timelock.EXECUTOR_ROLE(),
    ]) {
      expect(await timelock.hasRole(role, deployer)).to.equal(false);
    }
    expect(await timelock.hasRole(await timelock.DEFAULT_ADMIN_ROLE(), timelockAddr)).to.equal(true);
    expect(await timelock.hasRole(await timelock.PROPOSER_ROLE(), governorAddr)).to.equal(true);
    expect(await timelock.hasRole(await timelock.CANCELLER_ROLE(), governorAddr)).to.equal(false);
    expect((await roleHolders(timelockAddr)).get(await timelock.CANCELLER_ROLE()) ?? new Set()).to.have.property("size", 0);
    expect(await timelock.hasRole(await timelock.EXECUTOR_ROLE(), ethers.ZeroAddress)).to.equal(true);
    expect(await timelock.getMinDelay()).to.equal(BigInt(VOTING.timelockDelay));

    expect(await membership.owner()).to.equal(timelockAddr);
    expect(await membership.balanceOf(deployer)).to.equal(0n);
    expect(await governor.timelock()).to.equal(timelockAddr);
    expect(await governor.proposalThreshold()).to.equal(1n);
    expect(await governor.votingDelay()).to.equal(BigInt(VOTING.votingDelay));
    expect(await governor.votingPeriod()).to.equal(BigInt(VOTING.votingPeriod));
    expect(await governor["quorumNumerator()"]()).to.equal(BigInt(VOTING.quorumPercent));
  });

  it("registers a VDR through propose, vote, queue and execute", async () => {
    const { kanon, members, outsider } = await loadFixture(kanonFixture);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");

    await expect(
      kanon.resolver.connect(members[0]).registerVdr("wyedu", ethers.ZeroAddress, ""),
    ).to.be.revertedWithCustomError(kanon.resolver, "AccessControlUnauthorizedAccount");

    await proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu", members.slice(0, 3));
    expect(await kanon.resolver.exists("wyedu")).to.equal(true);
    expect(await kanon.resolver.isActive("wyedu")).to.equal(true);
    expect(await kanon.resolver.vdrCount()).to.equal(1n);
    expect(await kanon.resolver.hasRole(await kanon.resolver.REGISTRAR_ROLE(), outsider)).to.equal(false);
  });

  it("defaults to quorum 50 percent, so one of two Kanon members passes a proposal", async () => {
    const [, m1, m2, pauser] = await ethers.getSigners();
    const kanon = await deployKanon({
      ...VOTING,
      quorumPercent: undefined,
      pauser: await pauser.getAddress(),
      members: [await m1.getAddress(), await m2.getAddress()],
    });
    expect(KANON_QUORUM_PERCENT).to.equal(50);
    expect(await kanon.governor["quorumNumerator()"]()).to.equal(50n);
    await mine(1);
    expect(await kanon.governor.quorum((await ethers.provider.getBlockNumber()) - 1)).to.equal(1n);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    await proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu with one vote", [m2]);
    expect(await kanon.resolver.exists("wyedu")).to.equal(true);
  });

  it("contracts-1: on a real chain proposeAndExecute waits for blocks and never uses hardhat_mine or evm_increaseTime", async () => {
    const [, m1, m2, pauser] = await ethers.getSigners();
    const kanon = await deployKanon({
      votingDelay: 1,
      votingPeriod: 10,
      timelockDelay: 2,
      pauser: await pauser.getAddress(),
      members: [await m1.getAddress(), await m2.getAddress()],
    });
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    expect(await chainKind()).to.equal("dev");

    const provider = network.provider;
    const original = provider.request.bind(provider);
    const forbidden = ["hardhat_mine", "evm_increaseTime", "evm_setNextBlockTimestamp"];
    const used: string[] = [];
    provider.request = async (args) => {
      if (forbidden.includes(args.method)) {
        used.push(args.method);
        throw new Error(`OnlyHardhatNetworkError: ${args.method} is not available on this chain`);
      }
      return original(args);
    };
    const producer = setInterval(() => void original({ method: "evm_mine", params: [] }), 100);
    process.env.KANON_CHAIN_POLL_MS = "20";
    try {
      await proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu on a real chain", [m1], "real");
    } finally {
      clearInterval(producer);
      delete process.env.KANON_CHAIN_POLL_MS;
      provider.request = original;
    }
    expect(used).to.deep.equal([]);
    expect(await kanon.resolver.exists("wyedu")).to.equal(true);
  });

  it("contracts-2: besu-dev-local is the 55056 dev chain with five accounts, and besu-ajna is not a dev chain", () => {
    const local = hre.config.networks["besu-dev-local"] as { chainId?: number; accounts: unknown; gasPrice: unknown };
    expect(local.chainId).to.equal(55056);
    expect([...DEV_CHAIN_IDS]).to.include(BigInt(local.chainId ?? 0));
    expect((local.accounts as { count: number }).count).to.equal(5);
    expect(local.gasPrice).to.equal(0);
    expect([...DEV_CHAIN_IDS]).to.not.include(BigInt(hre.config.networks["besu-ajna"].chainId ?? 0));
  });

  it("keeps quorum a parameter: at 51 percent one of two members is not enough", async () => {
    const [, m1, m2, pauser] = await ethers.getSigners();
    const kanon = await deployKanon({
      ...VOTING,
      quorumPercent: 51,
      pauser: await pauser.getAddress(),
      members: [await m1.getAddress(), await m2.getAddress()],
    });
    await mine(1);
    expect(await kanon.governor.quorum((await ethers.provider.getBlockNumber()) - 1)).to.equal(2n);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    await expect(
      proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu with one vote", [m1]),
    ).to.be.revertedWithCustomError(kanon.governor, "GovernorUnexpectedProposalState");
    expect(await kanon.resolver.exists("wyedu")).to.equal(false);
  });

  it("adds a member through a proposal", async () => {
    const { kanon, members, outsider } = await loadFixture(kanonFixture);
    const calldata = kanon.membership.interface.encodeFunctionData("mint", [await outsider.getAddress()]);
    await proposeAndExecute(
      kanon.governor,
      [await kanon.membership.getAddress()],
      [0n],
      [calldata],
      "Add member",
      members.slice(0, 3),
    );
    expect(await kanon.membership.balanceOf(outsider)).to.equal(1n);
    expect(await kanon.membership.getVotes(outsider)).to.equal(1n);
  });

  it("does not let a non-member propose", async () => {
    const { kanon, outsider } = await loadFixture(kanonFixture);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    await expect(kanon.governor.connect(outsider).propose(targets, values, calldatas, "Register wyedu"))
      .to.be.revertedWithCustomError(kanon.governor, "GovernorInsufficientProposerVotes")
      .withArgs(await outsider.getAddress(), 0n, 1n);
  });

  it("defeats a proposal that misses quorum", async () => {
    const { kanon, members } = await loadFixture(kanonFixture);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    const description = "Register wyedu";
    const descriptionHash = ethers.id(description);
    const governor = kanon.governor;

    await governor.connect(members[0]).propose(targets, values, calldatas, description);
    const id = await governor.hashProposal(targets, values, calldatas, descriptionHash);
    await mine(VOTING.votingDelay + 1);
    await governor.connect(members[0]).castVote(id, 1);
    await governor.connect(members[1]).castVote(id, 1);
    await mine(VOTING.votingPeriod + 1);

    expect(await governor.quorum(await governor.proposalSnapshot(id))).to.equal(3n);
    expect(await governor.state(id)).to.equal(DEFEATED);
    await expect(governor.queue(targets, values, calldatas, descriptionHash)).to.be.revertedWithCustomError(
      governor,
      "GovernorUnexpectedProposalState",
    );
    expect(await kanon.resolver.exists("wyedu")).to.equal(false);
  });

  it("rounds quorum up so one member of three can't pass a proposal at 51 percent", async () => {
    const signers = await ethers.getSigners();
    const members = signers.slice(1, 4);
    const g = await deployGovernance({
      ...VOTING,
      quorumPercent: 51,
      name: "Quorum",
      symbol: "Q",
      members: await Promise.all(members.map((m) => m.getAddress())),
    });
    await mine(1);
    const now = BigInt(await ethers.provider.getBlockNumber()) - 1n;
    expect(await g.governor.quorum(now)).to.equal(2n);

    const target = await g.membership.getAddress();
    const calldata = g.membership.interface.encodeFunctionData("name");
    const description = "No-op";
    await g.governor.connect(members[0]).propose([target], [0n], [calldata], description);
    const id = await g.governor.hashProposal([target], [0n], [calldata], ethers.id(description));
    await mine(VOTING.votingDelay + 1);
    await g.governor.connect(members[0]).castVote(id, 1);
    await mine(VOTING.votingPeriod + 1);
    expect(await g.governor.state(id)).to.equal(DEFEATED);

    await g.membership.mint(await signers[4].getAddress());
    await mine(1);
    expect(await g.governor.quorum(BigInt(await ethers.provider.getBlockNumber()) - 1n)).to.equal(3n);
  });

  it("lets the proposer cancel a pending proposal", async () => {
    const { kanon, members } = await loadFixture(kanonFixture);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    const description = "Register wyedu";
    const descriptionHash = ethers.id(description);
    const governor = kanon.governor;

    await governor.connect(members[0]).propose(targets, values, calldatas, description);
    const id = await governor.hashProposal(targets, values, calldatas, descriptionHash);
    expect(await governor.proposalNeedsQueuing(id)).to.equal(true);
    await expect(governor.connect(members[1]).cancel(targets, values, calldatas, descriptionHash))
      .to.be.revertedWithCustomError(governor, "GovernorUnableToCancel")
      .withArgs(id, await members[1].getAddress());
    await expect(governor.connect(members[0]).cancel(targets, values, calldatas, descriptionHash))
      .to.emit(governor, "ProposalCanceled")
      .withArgs(id);
    expect(await governor.state(id)).to.equal(CANCELED);
  });

  it("cannot execute before the timelock delay", async () => {
    const { kanon, members } = await loadFixture(kanonFixture);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    const description = "Register wyedu";
    const descriptionHash = ethers.id(description);
    const governor = kanon.governor;

    await governor.connect(members[0]).propose(targets, values, calldatas, description);
    const id = await governor.hashProposal(targets, values, calldatas, descriptionHash);
    await mine(VOTING.votingDelay + 1);
    for (const m of members.slice(0, 3)) await governor.connect(m).castVote(id, 1);
    await mine(VOTING.votingPeriod + 1);
    await governor.queue(targets, values, calldatas, descriptionHash);
    await expect(governor.execute(targets, values, calldatas, descriptionHash)).to.be.revertedWithCustomError(
      kanon.timelock,
      "TimelockUnexpectedOperationState",
    );
  });
});
