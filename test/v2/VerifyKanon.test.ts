import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { SnapshotRestorer, mine, takeSnapshot, time } from "@nomicfoundation/hardhat-network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { KanonDeployment, deployKanon, deployVdr, registerVdrViaKanon } from "../../scripts/v2/deploy";
import { DEPLOY_ALLOWLIST_ADDRESS, proposeAndExecute, withProposer } from "../../scripts/v2/lib";
import { buildAllowlistProposal } from "../../scripts/v2/propose-deployers";
import { KanonVetParams, vetKanon } from "../../scripts/v2/verify-kanon";
import { predeploy } from "./platformHelpers";
import { deployMockVerifier } from "./helpers";

const KANON_TIMING = { votingDelay: 1, votingPeriod: 5, timelockDelay: 60 };

interface Root {
  kanon: KanonDeployment;
  members: HardhatEthersSigner[];
  outsider: HardhatEthersSigner;
  params: KanonVetParams;
}

async function deployRoot(): Promise<Root> {
  const [, m1, m2, outsider, pauser, m3] = await ethers.getSigners();
  const members = [m1, m2, m3];
  const kanon = await deployKanon({ ...KANON_TIMING, pauser: pauser.address, members: members.map((m) => m.address) });
  const params: KanonVetParams = {
    resolver: await kanon.resolver.getAddress(),
    kanonTimelock: await kanon.timelock.getAddress(),
    pauser: pauser.address,
    requireAllowlist: false,
  };
  return { kanon, members, outsider, params };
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

describe("v2 verify-kanon", () => {
  it("passes a deployKanon root and names its Governor and membership", async () => {
    const r = await deployRoot();
    const report = await vetKanon(r.params);
    expect(report.problems).to.deep.equal([]);
    expect(report.governor).to.equal(await r.kanon.governor.getAddress());
    expect(report.membership).to.equal(await r.kanon.membership.getAddress());
    expect((await vetKanon({ ...r.params, requireAllowlist: true })).problems).to.deep.equal([
      `allowlist ${DEPLOY_ALLOWLIST_ADDRESS}: no code, the genesis must predeploy it`,
    ]);
  });

  it("lists a resolver upgrade a Kanon proposal made and passes it", async () => {
    const r = await deployRoot();
    const resolver = r.params.resolver;
    const next = await (await ethers.deployContract("KanonResolverRegistry")).getAddress();
    const upgrade = r.kanon.resolver.interface.encodeFunctionData("upgradeToAndCall", [next, "0x"]);
    await proposeAndExecute(r.kanon.governor, [resolver], [0n], [upgrade], "Upgrade the resolver", r.members.slice(0, 2));
    const report = await vetKanon(r.params);
    expect(report.problems).to.deep.equal([]);
    expect(report.upgrades).to.have.length(1);
    expect(report.upgrades[0]).to.match(new RegExp(`^resolver ${resolver}: upgraded to ${next} by a Kanon proposal in tx 0x[0-9a-f]{64}$`));
  });

  it("flags an extra Kanon proposer, a stray timelock call and a foreign resolver registrar", async () => {
    const r = await deployRoot();
    const timelock = r.kanon.timelock;
    const proposer = await timelock.PROPOSER_ROLE();
    await impersonate(r.params.kanonTimelock, (t) => timelock.connect(t).grantRole(proposer, r.outsider.address));
    let problems = (await vetKanon(r.params)).problems;
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^kanonTimelock .*PROPOSER held by \[0x.*, 0x.*\], expected exactly the Kanon Governor/);

    const bomb = timelock.interface.encodeFunctionData("grantRole", [proposer, r.outsider.address]);
    await timelock.connect(r.outsider).schedule(r.params.kanonTimelock, 0n, bomb, ethers.ZeroHash, ethers.ZeroHash, 3600n);
    await impersonate(r.params.kanonTimelock, (t) => timelock.connect(t).revokeRole(proposer, r.outsider.address));
    problems = (await vetKanon(r.params)).problems;
    expect(problems).to.have.length(1);
    expect(problems[0]).to.match(/^kanonTimelock .*operation 0x[0-9a-f]{64} \(pending, .*was scheduled outside the Governor/);

    const resolver = r.kanon.resolver;
    const registrar = await resolver.REGISTRAR_ROLE();
    await impersonate(r.params.kanonTimelock, (t) => resolver.connect(t).grantRole(registrar, r.outsider.address));
    problems = (await vetKanon(r.params)).problems;
    expect(problems.some((x) => /^resolver .*REGISTRAR held by/.test(x) && x.includes(r.outsider.address))).to.equal(true);
  });

  it("lists every VDR a Kanon proposal registered", async () => {
    const r = await deployRoot();
    const vdr = await deployVdr({
      ...KANON_TIMING,
      quorumPercent: 51,
      kanon: r.kanon,
      name: "wyedu",
      governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members: r.members.map((m) => m.address),
      pauser: r.params.pauser,
      verifier: await (await deployMockVerifier()).getAddress(),
    });
    await registerVdrViaKanon(r.kanon, vdr, "", r.members.slice(0, 2));
    const report = await vetKanon(r.params);
    expect(report.problems).to.deep.equal([]);
    expect(report.vdrs).to.have.length(1);
    expect(report.vdrs[0]).to.match(
      new RegExp(`^resolver ${r.params.resolver}: registered VDR wyedu at ${await vdr.info.getAddress()} by a Kanon proposal in tx 0x[0-9a-f]{64}$`),
    );
  });

  it("flags a resolver whose bootstrap held every role, registered a VDR and then handed over (audit residue PoC)", async () => {
    const r = await deployRoot();
    const [deployer] = await ethers.getSigners();
    const d = deployer.address;
    const resolver = await ethers.getContractAt(
      "KanonResolverRegistry",
      await (await upgrades.deployProxy(await ethers.getContractFactory("KanonResolverRegistry"), [d, d, d, d], { kind: "uups" })).getAddress(),
    );
    const vdr = await deployVdr({
      ...KANON_TIMING,
      quorumPercent: 51,
      kanon: r.kanon,
      name: "wyedu",
      governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members: r.members.map((m) => m.address),
      pauser: r.params.pauser,
      verifier: await (await deployMockVerifier()).getAddress(),
    });
    await resolver.registerVdr("wyedu", await vdr.info.getAddress(), "");
    const roles = [await resolver.DEFAULT_ADMIN_ROLE(), await resolver.REGISTRAR_ROLE(), await resolver.UPGRADER_ROLE(), await resolver.PAUSER_ROLE()];
    const holders = [r.params.kanonTimelock, r.params.kanonTimelock, r.params.kanonTimelock, r.params.pauser];
    for (const [i, role] of roles.entries()) await resolver.grantRole(role, holders[i]);
    for (const role of [...roles].reverse()) await resolver.renounceRole(role, d);

    const address = await resolver.getAddress();
    const report = await vetKanon({ ...r.params, resolver: address });
    expect(report.vdrs).to.deep.equal([]);
    expect(report.problems.filter((x) => / held by \[/.test(x))).to.deep.equal([]);
    expect(report.problems.some((x) => new RegExp(`^resolver ${address}: registered VDR wyedu at .* outside a Kanon proposal in tx 0x`).test(x))).to.equal(true);
    expect(report.problems).to.include(`resolver ${address}: the proxy constructor granted REGISTRAR to ${d}, expected ${r.params.kanonTimelock}`);
    expect(report.problems.some((x) => x.startsWith(`resolver ${address}: revoked REGISTRAR from ${d} outside the proxy constructor and Kanon proposals`))).to.equal(true);
  });

  it("flags a registration bundled into the same tx as a permissionless Kanon execute", async () => {
    const r = await deployRoot();
    const t = r.params.kanonTimelock;
    const attacker = r.outsider;
    const bundler = await ethers.deployContract("TimelockController", [0, [attacker.address], [attacker.address], ethers.ZeroAddress], attacker);
    const b = await bundler.getAddress();
    const resolverAddress = await (
      await upgrades.deployProxy(await ethers.getContractFactory("KanonResolverRegistry"), [t, b, t, r.params.pauser], { kind: "uups" })
    ).getAddress();
    const resolver = await ethers.getContractAt("KanonResolverRegistry", resolverAddress);
    const vdr = await deployVdr({
      ...KANON_TIMING,
      quorumPercent: 51,
      kanon: r.kanon,
      name: "wyedu",
      governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members: r.members.map((m) => m.address),
      pauser: r.params.pauser,
      verifier: await (await deployMockVerifier()).getAddress(),
    });

    const registrar = await resolver.REGISTRAR_ROLE();
    const targets = [resolverAddress, resolverAddress];
    const values = [0n, 0n];
    const calldatas = [
      resolver.interface.encodeFunctionData("grantRole", [registrar, t]),
      resolver.interface.encodeFunctionData("revokeRole", [registrar, b]),
    ];
    const description = withProposer("Take back REGISTRAR", r.members[0].address);
    const descriptionHash = ethers.id(description);
    const governor = r.kanon.governor;
    await governor.connect(r.members[0]).propose(targets, values, calldatas, description);
    const proposalId = await governor.hashProposal(targets, values, calldatas, descriptionHash);
    await mine(KANON_TIMING.votingDelay + 1);
    for (const m of r.members.slice(0, 2)) await governor.connect(m).castVote(proposalId, 1);
    await mine(KANON_TIMING.votingPeriod + 1);
    await governor.queue(targets, values, calldatas, descriptionHash);
    await time.increase(KANON_TIMING.timelockDelay + 1);

    const salt = ethers.toBeHex((BigInt(await governor.getAddress()) << 96n) ^ BigInt(descriptionHash), 32);
    const register = resolver.interface.encodeFunctionData("registerVdr", ["wyedu", await vdr.info.getAddress(), ""]);
    const execute = r.kanon.timelock.interface.encodeFunctionData("executeBatch", [targets, values, calldatas, ethers.ZeroHash, salt]);
    const bt = [resolverAddress, t];
    await bundler.connect(attacker).scheduleBatch(bt, [0n, 0n], [register, execute], ethers.ZeroHash, ethers.ZeroHash, 0n);
    await bundler.connect(attacker).executeBatch(bt, [0n, 0n], [register, execute], ethers.ZeroHash, ethers.ZeroHash);
    expect(await resolver.exists("wyedu")).to.equal(true);

    const report = await vetKanon({ ...r.params, resolver: resolverAddress });
    expect(report.vdrs).to.deep.equal([]);
    expect(report.problems.some((x) => new RegExp(`^resolver ${resolverAddress}: registered VDR wyedu at .* outside a Kanon proposal in tx 0x`).test(x))).to.equal(true);
    expect(report.problems).to.include(`resolver ${resolverAddress}: the proxy constructor granted REGISTRAR to ${b}, expected ${t}`);
  });

  it("checks the allowlist owner and that every allowlist upgrade came from a Kanon proposal", async () => {
    const snapshot: SnapshotRestorer = await takeSnapshot();
    try {
      const [deployer] = await ethers.getSigners();
      await predeploy(deployer.address, [deployer.address]);
      const r = await deployRoot();
      const report = await vetKanon({ ...r.params, requireAllowlist: true });
      expect(report.problems).to.deep.equal([]);
      expect(report.allowlistImplementations).to.deep.equal([]);

      const next = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
      const proposal = await buildAllowlistProposal("upgrade", [next]);
      await proposeAndExecute(r.kanon.governor, proposal.targets, proposal.values, proposal.calldatas, proposal.description, r.members.slice(0, 2));
      const upgraded = await vetKanon({ ...r.params, requireAllowlist: true });
      expect(upgraded.allowlistImplementations).to.deep.equal([next]);
      expect(upgraded.problems).to.deep.equal([]);

      const allowlist = await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS);
      const rogue = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
      await impersonate(r.params.kanonTimelock, (t) => allowlist.connect(t).upgradeToAndCall(rogue, "0x"));
      const problems = (await vetKanon({ ...r.params, requireAllowlist: true })).problems;
      expect(problems.some((x) => x.startsWith(`allowlist ${DEPLOY_ALLOWLIST_ADDRESS}: upgraded to ${rogue} outside a Kanon proposal`))).to.equal(true);
    } finally {
      await snapshot.restore();
    }
  });
});
