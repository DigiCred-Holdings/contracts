import { expect } from "chai";
import { ethers } from "hardhat";
import { SnapshotRestorer, takeSnapshot } from "@nomicfoundation/hardhat-network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { KanonDeployment, deployKanon } from "../../scripts/v2/deploy";
import { DEPLOY_ALLOWLIST_ADDRESS, proposeAndExecute } from "../../scripts/v2/lib";
import { buildAllowlistProposal } from "../../scripts/v2/propose-deployers";
import { KanonVetParams, vetKanon } from "../../scripts/v2/verify-kanon";
import { predeploy } from "./platformHelpers";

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
