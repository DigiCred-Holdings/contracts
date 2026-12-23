import { expect } from "chai";
import hre, { ethers, network } from "hardhat";
import { loadFixture, mine } from "@nomicfoundation/hardhat-network-helpers";
import { BaseContract, Signer } from "ethers";
import { KanonMembership } from "../../typechain-types";
import { KanonDeployment, deployKanon, deployVdr } from "../../scripts/v2/deploy";
import {
  DEV_CHAIN_IDS,
  GovernanceDeployment,
  MIN_FOR_VOTES,
  MIN_MEMBERS,
  chainKind,
  deployGovernance,
  proposeAndExecute,
  withProposer,
} from "../../scripts/v2/lib";
import { deployMockOrgSource, deployVdrInfo, roleAddresses } from "./platformHelpers";
import { roleHolders } from "../../scripts/v2/verify-vdr";

const VOTING = { votingDelay: 2, votingPeriod: 10, quorumPercent: 60, timelockDelay: 3600 };
const CANCELED = 2n;
const DEFEATED = 3n;
const SUCCEEDED = 4n;
const AGAINST = 0;
const FOR = 1;
const ABSTAIN = 2;

describe("v2 KanonMembership", () => {
  interface MembershipFixture {
    membership: KanonMembership;
    owner: Signer;
    a: Signer;
    b: Signer;
    c: Signer;
    d: Signer;
  }

  async function membershipFixture(): Promise<MembershipFixture> {
    const [owner, a, b, c, d] = await ethers.getSigners();
    const membership = (await ethers.deployContract("KanonMembership", [
      "Kanon Membership",
      "KANON",
      await owner.getAddress(),
      [],
    ])) as unknown as KanonMembership;
    return { membership, owner, a, b, c, d };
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
    const { membership, owner, a, b, c, d } = await loadFixture(membershipFixture);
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
    for (const m of [c, d, owner]) await membership.mint(m);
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
    const { membership, a, b, c, d } = await loadFixture(membershipFixture);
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
    for (const m of [b, c, d]) await membership.mint(m);
    await membership.burn(1);
    expect(await membership.balanceOf(a)).to.equal(0n);
    expect(await membership.getVotes(a)).to.equal(0n);
    await membership.mint(a);
    expect(await membership.ownerOf(5)).to.equal(await a.getAddress());
    expect(await membership.getVotes(a)).to.equal(1n);
  });

  it("mints the first members in the constructor, so the deployer never has to own it", async () => {
    const [deployer, owner, a, b, c] = await ethers.getSigners();
    const members = [a, b, c].map((m) => m.address);
    const membership = await ethers.deployContract("KanonMembership", ["m", "M", owner.address, members]);
    expect(await membership.owner()).to.equal(owner.address);
    for (const [i, m] of members.entries()) {
      expect(await membership.ownerOf(i + 1)).to.equal(m);
      expect(await membership.delegates(m)).to.equal(m);
    }
    await mine(1);
    expect(await membership.getPastTotalSupply((await ethers.provider.getBlockNumber()) - 1)).to.equal(3n);
    await expect(membership.connect(deployer).mint(deployer.address)).to.be.revertedWithCustomError(
      membership,
      "OwnableUnauthorizedAccount",
    );
    await expect(ethers.deployContract("KanonMembership", ["m", "M", owner.address, [a.address, a.address]]))
      .to.be.revertedWithCustomError(membership, "AlreadyMember")
      .withArgs(a.address);
  });

  it("can't be renounced and moves ownership only when the new owner accepts", async () => {
    const { membership, owner, a, b } = await loadFixture(membershipFixture);
    await expect(membership.connect(a).renounceOwnership()).to.be.revertedWithCustomError(
      membership,
      "OwnableUnauthorizedAccount",
    );
    await expect(membership.connect(owner).renounceOwnership()).to.be.revertedWithCustomError(membership, "RenounceDisabled");
    await membership.connect(owner).transferOwnership(await a.getAddress());
    expect(await membership.owner()).to.equal(await owner.getAddress());
    expect(await membership.pendingOwner()).to.equal(await a.getAddress());
    await expect(membership.connect(b).acceptOwnership()).to.be.revertedWithCustomError(
      membership,
      "OwnableUnauthorizedAccount",
    );
    await membership.connect(a).acceptOwnership();
    expect(await membership.owner()).to.equal(await a.getAddress());
    expect(await membership.pendingOwner()).to.equal(ethers.ZeroAddress);
  });

  it("refuses a burn that would leave fewer than 3 members", async () => {
    const { membership, a, b, c, d } = await loadFixture(membershipFixture);
    expect(await membership.MIN_MEMBERS()).to.equal(BigInt(MIN_MEMBERS));
    for (const m of [a, b, c]) await membership.mint(m);
    await expect(membership.burn(1)).to.be.revertedWithCustomError(membership, "TooFewMembers").withArgs(2n, 3n);
    expect(await membership.balanceOf(a)).to.equal(1n);
    await membership.mint(d);
    await membership.burn(1);
    expect(await membership.balanceOf(a)).to.equal(0n);
    await expect(membership.burn(2)).to.be.revertedWithCustomError(membership, "TooFewMembers").withArgs(2n, 3n);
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
    const deployerAddr = await deployer.getAddress();
    const granted = await timelock.queryFilter(timelock.filters.RoleGranted(), 0);
    expect(granted.map((e) => e.args.account)).to.not.include(deployerAddr);
    const owners = await membership.queryFilter(membership.filters.OwnershipTransferred(), 0);
    expect(owners.map((e) => e.args.newOwner)).to.deep.equal([timelockAddr]);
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

  it("defaults to quorum 50 percent, so 2 of 3 Kanon members pass a proposal", async () => {
    const [, m1, m2, m3, pauser] = await ethers.getSigners();
    const kanon = await deployKanon({
      ...VOTING,
      quorumPercent: undefined,
      pauser: await pauser.getAddress(),
      members: await Promise.all([m1, m2, m3].map((m) => m.getAddress())),
    });
    expect(await kanon.governor["quorumNumerator()"]()).to.equal(50n);
    await mine(1);
    expect(await kanon.governor.quorum((await ethers.provider.getBlockNumber()) - 1)).to.equal(2n);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    await expect(
      proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu with one vote", [m2, m2]),
    ).to.be.rejectedWith(/at least 2 distinct voters/);
    await proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu with two votes", [m2, m3]);
    expect(await kanon.resolver.exists("wyedu")).to.equal(true);
  });

  it("contracts-1: on a real chain proposeAndExecute waits for blocks and never uses hardhat_mine or evm_increaseTime", async () => {
    const [, m1, m2, m3, pauser] = await ethers.getSigners();
    const kanon = await deployKanon({
      votingDelay: 1,
      votingPeriod: 10,
      timelockDelay: 2,
      pauser: await pauser.getAddress(),
      members: await Promise.all([m1, m2, m3].map((m) => m.getAddress())),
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
      await proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu on a real chain", [m1, m2], "real");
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

  it("keeps quorum a parameter: at 51 percent 2 of 5 members are not enough", async () => {
    const signers = await ethers.getSigners();
    const members = signers.slice(1, 6);
    const kanon = await deployKanon({
      ...VOTING,
      quorumPercent: 51,
      pauser: await signers[6].getAddress(),
      members: await Promise.all(members.map((m) => m.getAddress())),
    });
    await mine(1);
    expect(await kanon.governor.quorum((await ethers.provider.getBlockNumber()) - 1)).to.equal(3n);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    await expect(
      proposeAndExecute(kanon.governor, targets, values, calldatas, "Register wyedu with two votes", members.slice(0, 2)),
    ).to.be.revertedWithCustomError(kanon.governor, "GovernorUnexpectedProposalState");
    expect(await kanon.resolver.exists("wyedu")).to.equal(false);
  });

  it("a passed proposal can't move the proposal threshold off 1 or point the Governor at an address with no code", async () => {
    const { kanon, members, outsider } = await loadFixture(kanonFixture);
    const governor = await kanon.governor.getAddress();
    for (const threshold of [0n, 2n]) {
      const calldata = kanon.governor.interface.encodeFunctionData("setProposalThreshold", [threshold]);
      await expect(proposeAndExecute(kanon.governor, [governor], [0n], [calldata], `Threshold ${threshold}`, members.slice(0, 3)))
        .to.be.revertedWithCustomError(kanon.governor, "GovernorThresholdFixed")
        .withArgs(threshold);
    }
    const toEoa = kanon.governor.interface.encodeFunctionData("updateTimelock", [await outsider.getAddress()]);
    await expect(proposeAndExecute(kanon.governor, [governor], [0n], [toEoa], "Timelock to an EOA", members.slice(0, 3)))
      .to.be.revertedWithCustomError(kanon.governor, "GovernorTimelockWithoutCode")
      .withArgs(await outsider.getAddress());
    expect(await kanon.governor.proposalThreshold()).to.equal(1n);
    expect(await kanon.governor.timelock()).to.equal(await kanon.timelock.getAddress());
    await expect(kanon.governor.connect(members[0]).updateTimelock(await kanon.timelock.getAddress())).to.be.revertedWithCustomError(
      kanon.governor,
      "GovernorOnlyExecutor",
    );
  });

  it("a passed proposal moves the Governor to a new timelock, and the next proposal runs through it", async () => {
    const { kanon, members } = await loadFixture(kanonFixture);
    const voters = members.slice(0, 3);
    const governor = await kanon.governor.getAddress();
    const next = await ethers.deployContract("KanonTimelockV2", [60, [governor], [ethers.ZeroAddress], ethers.ZeroAddress]);
    const nextAddr = await next.getAddress();
    const move = kanon.governor.interface.encodeFunctionData("updateTimelock", [nextAddr]);
    await proposeAndExecute(kanon.governor, [governor], [0n], [move], "Move to a new timelock", voters);
    expect(await kanon.governor.timelock()).to.equal(nextAddr);

    const delay = kanon.governor.interface.encodeFunctionData("setVotingDelay", [3n]);
    await proposeAndExecute(kanon.governor, [governor], [0n], [delay], "Voting delay through the new timelock", voters);
    expect(await kanon.governor.votingDelay()).to.equal(3n);
    expect(await next.queryFilter(next.filters.CallExecuted())).to.have.length(1);
    await expect(kanon.governor.connect(members[0]).updateTimelock(nextAddr)).to.be.revertedWithCustomError(kanon.governor, "GovernorOnlyExecutor");
  });

  it("a passed proposal can't freeze the Governor through its settings, the timelock delay or the last proposer or executor", async () => {
    const { kanon, members } = await loadFixture(kanonFixture);
    const voters = members.slice(0, 3);
    const g = kanon.governor;
    const t = kanon.timelock;
    const governor = await g.getAddress();
    const timelock = await t.getAddress();
    const unbound = await ethers.deployContract("KanonTimelockV2", [60, [], [ethers.ZeroAddress], ethers.ZeroAddress]);
    const cases: [BaseContract, string, unknown[], string][] = [
      [g, "setVotingDelay", [120_961n], "GovernorVotingDelayTooLong"],
      [g, "setVotingPeriod", [120_961n], "GovernorVotingPeriodTooLong"],
      [g, "updateQuorumNumerator", [19n], "GovernorQuorumTooLow"],
      [g, "updateQuorumNumerator", [101n], "GovernorQuorumTooHigh"],
      [g, "updateTimelock", [await unbound.getAddress()], "GovernorTimelockNotProposer"],
      [t, "updateDelay", [7n * 86_400n + 1n], "TimelockDelayTooLong"],
      [t, "revokeRole", [await t.PROPOSER_ROLE(), governor], "TimelockLastHolder"],
      [t, "revokeRole", [await t.EXECUTOR_ROLE(), ethers.ZeroAddress], "TimelockLastHolder"],
    ];
    for (const [contract, fn, args, error] of cases) {
      const calldata = contract.interface.encodeFunctionData(fn, args);
      await expect(proposeAndExecute(g, [await contract.getAddress()], [0n], [calldata], `${fn} ${error}`, voters)).to.be.revertedWithCustomError(
        contract,
        error,
      );
    }

    const bounds = [
      g.interface.encodeFunctionData("setVotingDelay", [await g.MAX_VOTING_DELAY()]),
      g.interface.encodeFunctionData("setVotingPeriod", [await g.MAX_VOTING_PERIOD()]),
      g.interface.encodeFunctionData("updateQuorumNumerator", [await g.MAX_QUORUM_PERCENT()]),
    ];
    await proposeAndExecute(g, [governor, governor, governor], [0n, 0n, 0n], bounds, "Settings at the bounds", voters);
    // 100 percent of 5 members is all 5
    await proposeAndExecute(g, [timelock], [0n], [t.interface.encodeFunctionData("updateDelay", [await t.MAX_DELAY()])], "Delay at the bound", members);
    expect(await g.votingDelay()).to.equal(120_960n);
    expect(await g.votingPeriod()).to.equal(120_960n);
    expect(await g["quorumNumerator()"]()).to.equal(100n);
    expect(await t.getMinDelay()).to.equal(7n * 86_400n);
    await proposeAndExecute(g, [governor], [0n], [g.interface.encodeFunctionData("setVotingDelay", [2n])], "Still governable", members);
    expect(await g.votingDelay()).to.equal(2n);
  });

  it("refuses governance settings out of bounds at deploy", async () => {
    const [, m1, m2, m3] = await ethers.getSigners();
    const members = [m1.address, m2.address, m3.address];
    const base = { ...VOTING, name: "Bad", symbol: "BAD", members };
    const governor = await ethers.getContractFactory("KanonGovernor");
    const timelock = await ethers.getContractFactory("KanonTimelockV2");
    await expect(deployGovernance({ ...base, quorumPercent: 19 })).to.be.revertedWithCustomError(governor, "GovernorQuorumTooLow");
    await expect(deployGovernance({ ...base, quorumPercent: 101 })).to.be.revertedWithCustomError(governor, "GovernorQuorumTooHigh");
    await expect(deployGovernance({ ...base, votingDelay: 120_961 })).to.be.revertedWithCustomError(governor, "GovernorVotingDelayTooLong");
    await expect(deployGovernance({ ...base, votingPeriod: 120_961 })).to.be.revertedWithCustomError(governor, "GovernorVotingPeriodTooLong");
    await expect(deployGovernance({ ...base, timelockDelay: 7 * 86_400 + 1 })).to.be.revertedWithCustomError(timelock, "TimelockDelayTooLong");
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

    await mintAsTimelock(g, await signers[4].getAddress());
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

  it("binds a description to its proposer, so another member can't take it over and cancel it", async () => {
    const { kanon, members } = await loadFixture(kanonFixture);
    const { targets, values, calldatas } = await registerCall(kanon, "wyedu");
    const governor = kanon.governor;
    const description = withProposer("Register wyedu", await members[0].getAddress());
    expect(withProposer(description, await members[0].getAddress())).to.equal(description);
    expect(description).to.match(/#proposer=0x[0-9a-f]{40}$/);
    await expect(governor.connect(members[1]).propose(targets, values, calldatas, description))
      .to.be.revertedWithCustomError(governor, "GovernorRestrictedProposer")
      .withArgs(await members[1].getAddress());
    await expect(governor.connect(members[0]).propose(targets, values, calldatas, description)).to.emit(governor, "ProposalCreated");

    const id = await proposeAndExecute(governor, targets, values, calldatas, "Register wyedu again", members.slice(1, 4));
    const created = await governor.queryFilter(governor.filters.ProposalCreated(), 0);
    const last = created.find((e) => e.args.proposalId === id)!;
    expect(last.args.description).to.equal(withProposer("Register wyedu again", await members[1].getAddress()));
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

async function mintAsTimelock(g: GovernanceDeployment | KanonDeployment, member: string): Promise<void> {
  const timelock = await g.timelock.getAddress();
  await ethers.provider.send("hardhat_impersonateAccount", [timelock]);
  await ethers.provider.send("hardhat_setBalance", [timelock, "0x56BC75E2D63100000"]);
  await g.membership.connect(await ethers.getSigner(timelock)).mint(member);
  await ethers.provider.send("hardhat_stopImpersonatingAccount", [timelock]);
}

describe("v2 governance minimums: 3 members, 2 FOR votes", () => {
  interface MinFixture {
    g: GovernanceDeployment;
    members: Signer[];
    outsider: Signer;
  }

  async function threeMembers(): Promise<MinFixture> {
    const signers = await ethers.getSigners();
    const members = signers.slice(1, 4);
    const g = await deployGovernance({
      ...VOTING,
      quorumPercent: 51,
      name: "Min",
      symbol: "MIN",
      members: await Promise.all(members.map((m) => m.getAddress())),
    });
    return { g, members, outsider: signers[4] };
  }

  async function noop(g: GovernanceDeployment, description: string): Promise<{ target: string; calldata: string; id: bigint }> {
    const target = await g.membership.getAddress();
    const calldata = g.membership.interface.encodeFunctionData("name");
    const id = await g.governor.hashProposal([target], [0n], [calldata], ethers.id(description));
    return { target, calldata, id };
  }

  async function stateAfterVotes(g: GovernanceDeployment, voters: Signer[], supports: number[]): Promise<bigint> {
    const description = `No-op ${supports.join(",")}`;
    const { target, calldata, id } = await noop(g, description);
    await g.governor.connect(voters[0]).propose([target], [0n], [calldata], description);
    await mine(VOTING.votingDelay + 1);
    for (let i = 0; i < supports.length; i++) await g.governor.connect(voters[i]).castVote(id, supports[i]);
    await mine(VOTING.votingPeriod + 1);
    return g.governor.state(id);
  }

  it("exposes the minimums the scripts mirror", async () => {
    const { g } = await loadFixture(threeMembers);
    expect(await g.governor.MIN_MEMBERS()).to.equal(BigInt(MIN_MEMBERS));
    expect(await g.governor.MIN_FOR_VOTES()).to.equal(BigInt(MIN_FOR_VOTES));
    expect(await g.membership.MIN_MEMBERS()).to.equal(BigInt(MIN_MEMBERS));
  });

  it("1 FOR of 3 fails", async () => {
    const { g, members } = await loadFixture(threeMembers);
    expect(await stateAfterVotes(g, members, [FOR])).to.equal(DEFEATED);
  });

  it("2 FOR of 3 passes", async () => {
    const { g, members } = await loadFixture(threeMembers);
    expect(await stateAfterVotes(g, members, [FOR, FOR])).to.equal(SUCCEEDED);
  });

  it("2 FOR and 1 AGAINST passes", async () => {
    const { g, members } = await loadFixture(threeMembers);
    expect(await stateAfterVotes(g, members, [FOR, AGAINST, FOR])).to.equal(SUCCEEDED);
  });

  it("1 FOR and 2 ABSTAIN fails, abstain does not count toward quorum", async () => {
    const { g, members } = await loadFixture(threeMembers);
    expect(await stateAfterVotes(g, members, [FOR, ABSTAIN, ABSTAIN])).to.equal(DEFEATED);
  });

  it("2 FOR and 2 AGAINST fails", async () => {
    const { g, members, outsider } = await loadFixture(threeMembers);
    await mintAsTimelock(g, await outsider.getAddress());
    await mine(1);
    expect(await stateAfterVotes(g, [...members, outsider], [FOR, AGAINST, FOR, AGAINST])).to.equal(DEFEATED);
  });

  it("quorum never drops below 2 FOR votes, whatever the fraction", async () => {
    const signers = await ethers.getSigners();
    const members = signers.slice(1, 4);
    const g = await deployGovernance({
      ...VOTING,
      quorumPercent: 20,
      name: "Low",
      symbol: "LOW",
      members: await Promise.all(members.map((m) => m.getAddress())),
    });
    await mine(1);
    expect(await g.governor.quorum(BigInt(await ethers.provider.getBlockNumber()) - 1n)).to.equal(2n);
    expect(await stateAfterVotes(g, members, [FOR])).to.equal(DEFEATED);
  });

  it("at 100 percent every member has to vote FOR", async () => {
    const members = (await ethers.getSigners()).slice(1, 4);
    const g = await deployGovernance({
      ...VOTING,
      quorumPercent: 100,
      name: "All",
      symbol: "ALL",
      members: await Promise.all(members.map((m) => m.getAddress())),
    });
    await mine(1);
    expect(await stateAfterVotes(g, members, [FOR, FOR])).to.equal(DEFEATED);
    expect(await stateAfterVotes(g, members, [FOR, FOR, FOR])).to.equal(SUCCEEDED);
  });

  it("refuses a proposal while the Governor has fewer than 3 members", async () => {
    const [owner, m1, m2] = await ethers.getSigners();
    const membership = await ethers.deployContract("KanonMembership", ["Two", "TWO", owner.address, []]);
    const timelock = await ethers.deployContract("KanonTimelockV2", [60, [], [ethers.ZeroAddress], owner.address]);
    const governor = await ethers.deployContract("KanonGovernor", [
      "Two",
      await membership.getAddress(),
      await timelock.getAddress(),
      1,
      5,
      51,
    ]);
    await membership.mint(m1.address);
    await membership.mint(m2.address);
    await mine(1);
    const target = await membership.getAddress();
    const calldata = membership.interface.encodeFunctionData("name");
    await expect(governor.connect(m1).propose([target], [0n], [calldata], "No-op"))
      .to.be.revertedWithCustomError(governor, "GovernorTooFewMembers")
      .withArgs(2n, 3n);
    await membership.mint(owner.address);
    await mine(1);
    await expect(governor.connect(m1).propose([target], [0n], [calldata], "No-op")).to.emit(governor, "ProposalCreated");
  });

  it("defeats a proposal whose snapshot has fewer than 3 voters, even with 2 FOR", async () => {
    const [owner, m1, m2, m3] = await ethers.getSigners();
    const votes = await ethers.deployContract("MockVotes");
    const timelock = await ethers.deployContract("KanonTimelockV2", [60, [], [ethers.ZeroAddress], owner.address]);
    const governor = await ethers.deployContract("KanonGovernor", [
      "Shrunk",
      await votes.getAddress(),
      await timelock.getAddress(),
      2,
      5,
      51,
    ]);
    for (const [i, m] of [m1, m2, m3].entries()) await votes.mint(m.address, i + 1);
    await mine(1);
    const target = await votes.getAddress();
    const calldata = votes.interface.encodeFunctionData("name");
    await governor.connect(m1).propose([target], [0n], [calldata], "No-op");
    const id = await governor.hashProposal([target], [0n], [calldata], ethers.id("No-op"));
    await votes.burn(3);
    await mine(2);
    await governor.connect(m1).castVote(id, FOR);
    await governor.connect(m2).castVote(id, FOR);
    await mine(6);
    expect(await governor.state(id)).to.equal(DEFEATED);
  });

  it("removing a member through governance reverts while only 3 remain, and works once a 4th joins", async () => {
    const signers = await ethers.getSigners();
    const members = signers.slice(1, 4);
    const outsider = signers[4];
    const kanon = await deployKanon({
      ...VOTING,
      pauser: await signers[5].getAddress(),
      members: await Promise.all(members.map((m) => m.getAddress())),
    });
    const membershipAddress = await kanon.membership.getAddress();
    const burn = kanon.membership.interface.encodeFunctionData("burn", [3n]);
    await expect(
      proposeAndExecute(kanon.governor, [membershipAddress], [0n], [burn], "Remove member 3", members.slice(0, 2)),
    ).to.be.revertedWithCustomError(kanon.membership, "TooFewMembers");
    expect(await kanon.membership.balanceOf(members[2])).to.equal(1n);

    const mint = kanon.membership.interface.encodeFunctionData("mint", [await outsider.getAddress()]);
    const both = [membershipAddress, membershipAddress];
    await proposeAndExecute(kanon.governor, both, [0n, 0n], [mint, burn], "Replace member 3", members.slice(0, 2));
    expect(await kanon.membership.balanceOf(members[2])).to.equal(0n);
    expect(await kanon.membership.balanceOf(outsider)).to.equal(1n);
  });

  it("deploy scripts refuse fewer than 3 distinct members", async () => {
    const [, m1, m2, m3, pauser] = await ethers.getSigners();
    const two = [m1.address, m2.address];
    await expect(deployGovernance({ ...VOTING, name: "Two", symbol: "TWO", members: two })).to.be.rejectedWith(
      /at least 3 distinct members, got 2/,
    );
    await expect(deployKanon({ ...VOTING, pauser: pauser.address, members: [...two, m2.address] })).to.be.rejectedWith(
      /at least 3 distinct members, got 2/,
    );
    const kanon = await deployKanon({ ...VOTING, pauser: pauser.address, members: [...two, m3.address] });
    await expect(
      deployVdr({
        ...VOTING,
        kanon,
        name: "two",
        governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
        governanceOrgName: "Two",
        endpoint: "https://two.example",
        members: two,
        pauser: pauser.address,
        verifier: ethers.ZeroAddress,
      }),
    ).to.be.rejectedWith(/at least 3 distinct members, got 2/);
  });
});
