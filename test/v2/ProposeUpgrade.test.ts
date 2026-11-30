import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { deployKanon, deployVdr } from "../../scripts/v2/deploy";
import { proposeAndExecute } from "../../scripts/v2/lib";
import { buildUpgradeProposal, requireCleanCheckoutAt } from "../../scripts/v2/propose-upgrade";
import { deployMockVerifier } from "./helpers";

const VOTING = { votingDelay: 1, votingPeriod: 5, quorumPercent: 51, timelockDelay: 60 };
const COMMIT = "a".repeat(40);

describe("v2 propose-upgrade", () => {
  it("builds a Kanon proposal that names the commit and build, and refuses another build", async () => {
    const [, m1, m2, m3, pauser] = await ethers.getSigners();
    const members = [m1.address, m2.address, m3.address];
    const kanon = await deployKanon({ ...VOTING, pauser: pauser.address, members });
    const vdr = await deployVdr({
      ...VOTING,
      kanon,
      name: "wyedu",
      governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
      governanceOrgName: "Wyoming Education Governance",
      endpoint: "https://governance.wyedu.example",
      members,
      pauser: pauser.address,
      verifier: await (await deployMockVerifier()).getAddress(),
    });
    const proxy = await vdr.registries.schemaRegistry.getAddress();
    const next = await (await ethers.deployContract("KanonSchemaRegistry")).getAddress();

    const proposal = await buildUpgradeProposal({ contract: "KanonSchemaRegistry", proxy, implementation: next, commit: COMMIT });
    expect(proposal.targets).to.deep.equal([proxy]);
    expect(proposal.description).to.match(
      new RegExp(`^Upgrade KanonSchemaRegistry ${proxy} to ${next} \\(commit ${COMMIT}, build-info [0-9a-f]{32}\\)$`),
    );
    await proposeAndExecute(kanon.governor, proposal.targets, proposal.values, proposal.calldatas, proposal.description, [m1, m2]);
    expect(await upgrades.erc1967.getImplementationAddress(proxy)).to.equal(next);

    const wrong = await (await ethers.deployContract("KanonOrgRegistry")).getAddress();
    await expect(buildUpgradeProposal({ contract: "KanonSchemaRegistry", proxy, implementation: wrong, commit: COMMIT })).to.be.rejectedWith(
      /is not this checkout's .*KanonSchemaRegistry build/,
    );
    await expect(buildUpgradeProposal({ contract: "KanonSchemaRegistry", proxy, implementation: next, commit: "main" })).to.be.rejectedWith(
      /full lowercase sha/,
    );
    expect(() => requireCleanCheckoutAt("0".repeat(40))).to.throw();
  });
});
