import { expect } from "chai";
import { ethers } from "hardhat";
import { SnapshotRestorer, loadFixture, setCode, setStorageAt, takeSnapshot } from "@nomicfoundation/hardhat-network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { Network, Provider, TransactionRequest, ZeroAddress, keccak256, resolveAddress, toBeHex, zeroPadValue } from "ethers";
import { KanonDeployAllowlist } from "../../typechain-types";
import { deployKanon } from "../../scripts/v2/deploy";
import {
  DEPLOY_ALLOWLIST_ADDRESS,
  V1_ALLOWLIST_CODE_HASH,
  proposeAndExecute,
  requireDeployableChain,
  runsV1Allowlist,
} from "../../scripts/v2/lib";
import { buildAllowlistProposal } from "../../scripts/v2/propose-deployers";
import { vetAllowlist } from "../../scripts/v2/verify-allowlist";
import { vetKanon } from "../../scripts/v2/verify-kanon";
import { mappingSlot } from "./platformHelpers";
import v1 from "./vectors/account-permissions-v1.json";

const VOTING = { votingDelay: 1, votingPeriod: 5, timelockDelay: 60 };
const PROXY_FQN = "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy";

describe("v2 on chain 55055 with the v1 AccountPermissions at 0x...8888", function () {
  let snapshot: SnapshotRestorer;
  let signers: HardhatEthersSigner[];

  before(async function () {
    snapshot = await takeSnapshot();
    signers = await ethers.getSigners();
  });

  after(async function () {
    await snapshot.restore();
  });

  // Like 55055: the genesis sets the runtime and the owner only, and the owner added one deployer later.
  async function fixture(): Promise<{ allowlist: KanonDeployAllowlist; owner: HardhatEthersSigner; existing: HardhatEthersSigner }> {
    const [owner, existing] = [signers[7], signers[8]];
    await setCode(DEPLOY_ALLOWLIST_ADDRESS, v1.runtime);
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, 0, zeroPadValue(owner.address, 32));
    const allowlist = (await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS)) as unknown as KanonDeployAllowlist;
    await allowlist.connect(owner).addDeployer(existing.address);
    return { allowlist, owner, existing };
  }

  // The deploy-permissioning plugin's answer to a create-shaped call from a sender the allowlist does not list.
  function behindPlugin(allowlist: KanonDeployAllowlist): Pick<Provider, "getNetwork" | "call"> {
    return {
      getNetwork: async () => ({ chainId: 55055n }) as Network,
      call: async (tx: TransactionRequest) => {
        const from = tx.from ? await resolveAddress(tx.from) : ZeroAddress;
        if (!tx.to && !(await allowlist.canDeploy(from))) {
          throw new Error(`Plugin has marked the transaction as invalid (deploy-permissioning: sender ${from.toLowerCase()} is not an allowed deployer)`);
        }
        return ethers.provider.call(tx);
      },
    };
  }

  it("runs the 55055 genesis runtime", async function () {
    expect(V1_ALLOWLIST_CODE_HASH).to.equal("0x8b4221490185587f0190f688955b53035c62a25aa1b29cc93efa20b1f6cf754c");
    expect(keccak256(v1.runtime)).to.equal(V1_ALLOWLIST_CODE_HASH);
    const { allowlist, owner, existing } = await loadFixture(fixture);
    expect(await ethers.provider.getCode(DEPLOY_ALLOWLIST_ADDRESS)).to.equal(v1.runtime);
    expect(await runsV1Allowlist()).to.equal(true);
    expect(await allowlist.owner()).to.equal(owner.address);
    expect(await allowlist.getAllDeployers()).to.deep.equal([existing.address]);
    expect(await ethers.provider.getStorage(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(existing.address))).to.equal(toBeHex(1, 32));
  });

  it("sends the Cancun probe from the deploy key and names a key that is not an allowed deployer", async function () {
    const { allowlist, owner } = await loadFixture(fixture);
    const deployKey = signers[0].address;
    await expect(requireDeployableChain(behindPlugin(allowlist), deployKey)).to.be.rejectedWith(
      new RegExp(`^${deployKey} is not an allowed deployer on chain 55055, refusing to deploy Kanon v2: .*deploy-permissioning`),
    );
    await allowlist.connect(owner).addDeployer(deployKey);
    await expect(requireDeployableChain(behindPlugin(allowlist), deployKey)).to.eventually.equal(55055n);
  });

  it("deploys Kanon with the deploy key on the list, then the v1 owner hands over and Kanon proposals change deployers", async function () {
    const { allowlist, owner, existing } = await loadFixture(fixture);
    const [deployer, m1, m2, m3, pauser, , newDeployer] = signers;
    const params = { ...VOTING, pauser: pauser.address, members: [m1.address, m2.address, m3.address] };

    const nonce = await deployer.getNonce();
    await expect(deployKanon(params)).to.be.rejectedWith(/is not an allowed deployer on the v1 allowlist/);
    expect(await deployer.getNonce()).to.equal(nonce);

    await allowlist.connect(owner).addDeployer(deployer.address);
    const kanon = await deployKanon(params);
    const timelock = await kanon.timelock.getAddress();
    expect(kanon.deployAllowlistHandover).to.equal("pending");
    expect(await allowlist.owner()).to.equal(owner.address);
    expect((await vetAllowlist(timelock)).problems).to.deep.equal([
      `${DEPLOY_ALLOWLIST_ADDRESS}: owner is ${owner.address}, expected the Kanon timelock ${timelock}`,
    ]);

    expect((await vetKanon({ resolver: await kanon.resolver.getAddress(), kanonTimelock: timelock, pauser: pauser.address, requireAllowlist: true })).problems).to.deep.equal([
      `${DEPLOY_ALLOWLIST_ADDRESS}: owner is ${owner.address}, expected the Kanon timelock ${timelock}`,
    ]);
    await allowlist.connect(owner).transferOwnership(timelock);
    expect(await allowlist.owner()).to.equal(timelock);
    await expect(allowlist.connect(owner).addDeployer(newDeployer.address)).to.be.revertedWith("Only owner can call this function");

    const add = await buildAllowlistProposal("add", [newDeployer.address]);
    await proposeAndExecute(kanon.governor, add.targets, add.values, add.calldatas, add.description, [m1, m2]);
    expect(await allowlist.canDeploy(newDeployer.address)).to.equal(true);
    const remove = await buildAllowlistProposal("remove", [deployer.address, existing.address]);
    await proposeAndExecute(kanon.governor, remove.targets, remove.values, remove.calldatas, remove.description, [m1, m2]);
    expect(await allowlist.canDeploy(deployer.address)).to.equal(false);
    expect(await allowlist.canDeploy(existing.address)).to.equal(false);

    expect(await vetAllowlist(timelock)).to.deep.equal({ problems: [], deployers: [newDeployer.address], owner: timelock });
    const report = await vetKanon({ resolver: await kanon.resolver.getAddress(), kanonTimelock: timelock, pauser: pauser.address, requireAllowlist: true });
    expect(report.problems).to.deep.equal([]);
    expect(report.allowlistImplementations).to.deep.equal([]);
    expect(await runsV1Allowlist()).to.equal(true);
  });

  it("propose-deployers refuses an upgrade of the v1 allowlist", async function () {
    await loadFixture(fixture);
    const impl = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
    await expect(buildAllowlistProposal("upgrade", [impl])).to.be.rejectedWith(
      `${DEPLOY_ALLOWLIST_ADDRESS} runs the v1 AccountPermissions, which has no upgradeToAndCall`,
    );
  });

  it("propose-deployers looks for the v1 code at the allowlist it is given", async function () {
    await loadFixture(fixture);
    const impl = await (await ethers.deployContract("KanonDeployAllowlist")).getAddress();
    const other = "0x0000000000000000000000000000000000009999";
    await setCode(other, v1.runtime);
    await setCode(DEPLOY_ALLOWLIST_ADDRESS, "0x");
    await expect(buildAllowlistProposal("upgrade", [impl], other)).to.be.rejectedWith(
      `${other} runs the v1 AccountPermissions, which has no upgradeToAndCall`,
    );
  });

  it("verify-allowlist takes only the exact v1 runtime in place of the proxy checks and keeps the canDeploy check", async function () {
    const { allowlist, owner, existing } = await loadFixture(fixture);
    const timelock = signers[9].address;
    await allowlist.connect(owner).transferOwnership(timelock);
    expect((await vetAllowlist(timelock)).problems).to.deep.equal([]);

    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, mappingSlot(existing.address), toBeHex(0, 32));
    expect((await vetAllowlist(timelock)).problems).to.deep.equal([`${DEPLOY_ALLOWLIST_ADDRESS}: ${existing.address} is listed but canDeploy is false`]);

    await setCode(DEPLOY_ALLOWLIST_ADDRESS, v1.runtime + "00");
    expect(await runsV1Allowlist()).to.equal(false);
    const problems = (await vetAllowlist(timelock)).problems;
    expect(problems).to.include(`${DEPLOY_ALLOWLIST_ADDRESS}: proxy runtime is not the stock ${PROXY_FQN} build`);
    expect(problems).to.include(`${DEPLOY_ALLOWLIST_ADDRESS}: not an ERC-1967 proxy`);
  });
});
