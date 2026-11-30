import { expect } from "chai";
import hre, { ethers } from "hardhat";
import { SnapshotRestorer, loadFixture, setCode, setStorageAt, takeSnapshot } from "@nomicfoundation/hardhat-network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { AbiCoder, keccak256, toBeHex, zeroPadValue } from "ethers";
import { KanonDeployAllowlist } from "../../typechain-types";
import { deployKanon } from "../../scripts/v2/deploy";
import { DEPLOY_ALLOWLIST_ADDRESS, proposeAndExecute } from "../../scripts/v2/lib";
import { buildAllowlistProposal } from "../../scripts/v2/propose-deployers";
import { vetAllowlist } from "../../scripts/v2/verify-allowlist";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ALLOWLIST_FQN = "contracts/v2/permissioning/KanonDeployAllowlist.sol:KanonDeployAllowlist";
const PROXY_FQN = "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy";
const VOTING = { votingDelay: 1, votingPeriod: 5, timelockDelay: 60 };
const coder = AbiCoder.defaultAbiCoder();

function mappingSlot(account: string): string {
  return keccak256(coder.encode(["address", "uint256"], [account, 1]));
}

async function implementationOf(proxy: string): Promise<string> {
  return ethers.getAddress("0x" + (await ethers.provider.getStorage(proxy, IMPLEMENTATION_SLOT)).slice(26));
}

/** Writes the same code and storage as the genesis alloc does. */
async function predeploy(owner: string, deployers: string[]): Promise<{ allowlist: KanonDeployAllowlist; impl: string }> {
  const impl = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
  await setCode(DEPLOY_ALLOWLIST_ADDRESS, (await hre.artifacts.readArtifact(PROXY_FQN)).deployedBytecode);
  await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, IMPLEMENTATION_SLOT, zeroPadValue(impl, 32));
  await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, 0, zeroPadValue(owner, 32));
  const arrayBase = BigInt(keccak256(toBeHex(2, 32)));
  for (const [i, d] of deployers.entries()) {
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(d), toBeHex(1, 32));
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, arrayBase + BigInt(i), zeroPadValue(d, 32));
  }
  await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, 2, toBeHex(deployers.length, 32));
  const allowlist = (await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS)) as unknown as KanonDeployAllowlist;
  return { allowlist, impl };
}

describe("v2 KanonDeployAllowlist", function () {
  let snapshot: SnapshotRestorer;
  let signers: HardhatEthersSigner[];

  before(async function () {
    snapshot = await takeSnapshot();
    signers = await ethers.getSigners();
  });

  after(async function () {
    await snapshot.restore();
  });

  async function fixture(): Promise<{ allowlist: KanonDeployAllowlist; impl: string }> {
    return predeploy(signers[0].address, [signers[0].address, signers[1].address]);
  }

  it("pins allowedDeployers at slot 1 and has no immutables in either runtime", async function () {
    const buildInfo = await hre.artifacts.getBuildInfo(ALLOWLIST_FQN);
    const [source, name] = ALLOWLIST_FQN.split(":");
    const out = buildInfo!.output.contracts[source][name] as unknown as {
      storageLayout: { storage: { label: string; slot: string; offset: number }[] };
      evm: { deployedBytecode: { immutableReferences?: Record<string, unknown> } };
    };
    expect(out.storageLayout.storage.map((v) => [v.label, v.slot, v.offset])).to.deep.equal([
      ["owner", "0", 0],
      ["allowedDeployers", "1", 0],
      ["deployersList", "2", 0],
    ]);
    expect(out.evm.deployedBytecode.immutableReferences ?? {}).to.deep.equal({});
    const [proxySource, proxyName] = PROXY_FQN.split(":");
    const proxyInfo = await hre.artifacts.getBuildInfo(PROXY_FQN);
    expect(proxyInfo!.output.contracts[proxySource][proxyName].evm.deployedBytecode.immutableReferences ?? {}).to.deep.equal({});

    const { allowlist } = await loadFixture(fixture);
    const fresh = signers[5].address;
    expect(await ethers.provider.getStorage(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(fresh))).to.equal(toBeHex(0, 32));
    await allowlist.addDeployer(fresh);
    expect(await ethers.provider.getStorage(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(fresh))).to.equal(toBeHex(1, 32));
  });

  it("reads the predeployed genesis storage", async function () {
    const { allowlist } = await loadFixture(fixture);
    expect(await allowlist.owner()).to.equal(signers[0].address);
    expect(await allowlist.version()).to.equal("2.0.0");
    expect(await allowlist.canDeploy(signers[1].address)).to.equal(true);
    expect(await allowlist.canDeploy(signers[2].address)).to.equal(false);
    expect(await allowlist.getAllDeployers()).to.deep.equal([signers[0].address, signers[1].address]);
  });

  it("only the owner can add, remove, transfer or upgrade", async function () {
    const { allowlist } = await loadFixture(fixture);
    const stranger = allowlist.connect(signers[3]);
    const other = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
    for (const call of [
      stranger.addDeployer(signers[4].address),
      stranger.removeDeployer(signers[1].address),
      stranger.transferOwnership(signers[3].address),
      stranger.upgradeToAndCall(other, "0x"),
    ]) {
      await expect(call).to.be.revertedWithCustomError(allowlist, "NotOwner").withArgs(signers[3].address);
    }
  });

  it("adds once, removes, and refuses the zero address and a non-deployer", async function () {
    const { allowlist } = await loadFixture(fixture);
    const d = signers[4].address;
    await expect(allowlist.addDeployer(d)).to.emit(allowlist, "DeployerAdded").withArgs(d);
    await expect(allowlist.addDeployer(d)).to.not.emit(allowlist, "DeployerAdded");
    expect(await allowlist.getAllDeployers()).to.have.length(3);
    await expect(allowlist.addDeployer(ethers.ZeroAddress)).to.be.revertedWithCustomError(allowlist, "ZeroAddress");

    await expect(allowlist.removeDeployer(signers[0].address)).to.emit(allowlist, "DeployerRemoved").withArgs(signers[0].address);
    expect(await allowlist.canDeploy(signers[0].address)).to.equal(false);
    expect(await allowlist.getAllDeployers()).to.deep.equal([d, signers[1].address]);
    await expect(allowlist.removeDeployer(signers[0].address))
      .to.be.revertedWithCustomError(allowlist, "NotDeployer")
      .withArgs(signers[0].address);
    await expect(allowlist.transferOwnership(ethers.ZeroAddress)).to.be.revertedWithCustomError(allowlist, "ZeroAddress");
  });

  it("an upgrade keeps the slot 1 data and needs version() on the new implementation", async function () {
    const { allowlist, impl } = await loadFixture(fixture);
    const next = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
    await expect(allowlist.upgradeToAndCall(next, "0x")).to.emit(allowlist, "Upgraded").withArgs(next);
    expect(await implementationOf(DEPLOY_ALLOWLIST_ADDRESS)).to.equal(next);
    expect(await allowlist.canDeploy(signers[1].address)).to.equal(true);
    expect(await allowlist.getAllDeployers()).to.deep.equal([signers[0].address, signers[1].address]);
    expect(await allowlist.owner()).to.equal(signers[0].address);

    const noVersion = await (await ethers.deployContract("PoseidonT4")).getAddress();
    for (const bad of [noVersion, signers[6].address]) {
      await expect(allowlist.upgradeToAndCall(bad, "0x")).to.be.revertedWithCustomError(allowlist, "MissingVersion").withArgs(bad);
    }
    expect(await implementationOf(DEPLOY_ALLOWLIST_ADDRESS)).to.equal(next);
    expect(impl).to.not.equal(next);
  });

  it("refuses upgradeToAndCall on the implementation itself", async function () {
    const { impl } = await loadFixture(fixture);
    const direct = await ethers.getContractAt("KanonDeployAllowlist", impl);
    await expect(direct.upgradeToAndCall(impl, "0x")).to.be.revertedWithCustomError(direct, "NotProxy");
  });

  it("deployKanon hands ownership to the Kanon timelock and a proposal then changes the list", async function () {
    const { allowlist } = await loadFixture(fixture);
    const [deployer, m1, m2, m3, pauser, , newDeployer, newOwner] = signers;
    const kanon = await deployKanon({ ...VOTING, pauser: pauser.address, members: [m1.address, m2.address, m3.address] });
    const timelock = await kanon.timelock.getAddress();
    expect(kanon.deployAllowlistHandedOver).to.equal(true);
    expect(await allowlist.owner()).to.equal(timelock);
    expect(await allowlist.canDeploy(deployer.address)).to.equal(true);
    await expect(allowlist.connect(deployer).addDeployer(newDeployer.address))
      .to.be.revertedWithCustomError(allowlist, "NotOwner")
      .withArgs(deployer.address);
    expect((await vetAllowlist(timelock)).problems).to.deep.equal([]);

    const add = await buildAllowlistProposal("add", [newDeployer.address]);
    await proposeAndExecute(kanon.governor, add.targets, add.values, add.calldatas, add.description, [m1, m2]);
    expect(await allowlist.canDeploy(newDeployer.address)).to.equal(true);

    const remove = await buildAllowlistProposal("remove", [deployer.address]);
    await proposeAndExecute(kanon.governor, remove.targets, remove.values, remove.calldatas, remove.description, [m1, m2]);
    expect(await allowlist.canDeploy(deployer.address)).to.equal(false);

    const next = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
    const upgrade = await buildAllowlistProposal("upgrade", [next]);
    await proposeAndExecute(kanon.governor, upgrade.targets, upgrade.values, upgrade.calldatas, upgrade.description, [m1, m2]);
    expect(await implementationOf(DEPLOY_ALLOWLIST_ADDRESS)).to.equal(next);
    expect(await allowlist.getAllDeployers()).to.deep.equal([newDeployer.address, signers[1].address]);
    expect(await vetAllowlist(timelock)).to.deep.equal({ problems: [], deployers: [newDeployer.address, signers[1].address] });

    const handover = await buildAllowlistProposal("transfer-owner", [newOwner.address]);
    expect(handover.description).to.equal(`Transfer deploy allowlist ownership to ${newOwner.address}`);
    await proposeAndExecute(kanon.governor, handover.targets, handover.values, handover.calldatas, handover.description, [m2, m3]);
    expect(await allowlist.owner()).to.equal(newOwner.address);
    await expect(allowlist.connect(newOwner).removeDeployer(signers[1].address)).to.emit(allowlist, "DeployerRemoved");
    expect(await allowlist.getAllDeployers()).to.deep.equal([newDeployer.address]);
  });

  it("deployKanon refuses to start when the signer does not own the allowlist", async function () {
    await predeploy(signers[3].address, []);
    await expect(
      deployKanon({
        ...VOTING,
        pauser: signers[4].address,
        members: [signers[1].address, signers[2].address, signers[3].address],
      }),
    ).to.be.rejectedWith(/owned by .*not the deploying signer/);
  });

  it("verify-allowlist flags a foreign owner and a foreign implementation", async function () {
    const { allowlist } = await loadFixture(fixture);
    const timelock = signers[7].address;
    let report = await vetAllowlist(timelock);
    expect(report.problems).to.have.length(1);
    expect(report.problems[0]).to.match(/owner is .*expected the Kanon timelock/);

    await allowlist.transferOwnership(timelock);
    const altered = signers[8].address;
    await setCode(altered, (await hre.artifacts.readArtifact(ALLOWLIST_FQN)).deployedBytecode + "00");
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, IMPLEMENTATION_SLOT, zeroPadValue(altered, 32));
    report = await vetAllowlist(timelock);
    expect(report.problems).to.have.length(1);
    expect(report.problems[0]).to.match(/is not the audited .*KanonDeployAllowlist build/);
  });

  it("verify-allowlist flags an altered proxy runtime and a listed deployer the mapping does not allow", async function () {
    const { allowlist, impl } = await loadFixture(fixture);
    const timelock = signers[7].address;
    await allowlist.transferOwnership(timelock);
    expect((await vetAllowlist(timelock)).problems).to.deep.equal([]);

    const proxyCode = (await hre.artifacts.readArtifact(PROXY_FQN)).deployedBytecode;
    await setCode(DEPLOY_ALLOWLIST_ADDRESS, proxyCode + "00");
    let report = await vetAllowlist(timelock);
    expect(report.problems).to.have.length(1);
    expect(report.problems[0]).to.match(/proxy runtime is not the stock .*ERC1967Proxy build/);
    await setCode(DEPLOY_ALLOWLIST_ADDRESS, proxyCode);
    expect(await implementationOf(DEPLOY_ALLOWLIST_ADDRESS)).to.equal(impl);

    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(signers[1].address), toBeHex(0, 32));
    report = await vetAllowlist(timelock);
    expect(report.problems).to.deep.equal([`${DEPLOY_ALLOWLIST_ADDRESS}: ${signers[1].address} is listed but canDeploy is false`]);
  });

  it("removes a deployer seeded in the mapping but missing from the list", async function () {
    const { allowlist } = await predeploy(signers[0].address, []);
    const unlisted = signers[5].address;
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(unlisted), toBeHex(1, 32));
    expect(await allowlist.canDeploy(unlisted)).to.equal(true);
    expect(await allowlist.getAllDeployers()).to.deep.equal([]);
    await expect(allowlist.removeDeployer(unlisted)).to.emit(allowlist, "DeployerRemoved").withArgs(unlisted);
    expect(await allowlist.canDeploy(unlisted)).to.equal(false);
  });

  it("propose-deployers refuses bad input", async function () {
    await expect(buildAllowlistProposal("add", [])).to.be.rejectedWith(/no addresses/);
    await expect(buildAllowlistProposal("add", ["0x1234"])).to.be.rejectedWith(/not an address/);
    await expect(buildAllowlistProposal("add", [signers[1].address, signers[1].address])).to.be.rejectedWith(/duplicate/);
    await expect(buildAllowlistProposal("upgrade", [signers[1].address])).to.be.rejectedWith(/no code/);
    await expect(buildAllowlistProposal("transfer-owner", [signers[1].address, signers[2].address])).to.be.rejectedWith(
      /exactly one new owner/,
    );
    await expect(buildAllowlistProposal("transfer-owner", [ethers.ZeroAddress])).to.be.rejectedWith(/zero address/);
  });
});
