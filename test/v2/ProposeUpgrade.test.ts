import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { deployKanon, deployVdr, registerVdrViaKanon } from "../../scripts/v2/deploy";
import { proposeAndExecute } from "../../scripts/v2/lib";
import { buildUpgradeProposal, proxyRole, requireCleanCheckoutAt } from "../../scripts/v2/propose-upgrade";
import { deployMockVerifier } from "./helpers";

const VOTING = { votingDelay: 1, votingPeriod: 5, quorumPercent: 51, timelockDelay: 60 };
const COMMIT = "a".repeat(40);

describe("v2 propose-upgrade", () => {
  it("builds a Kanon proposal that names the proxy's role, the commit and build, and refuses another build or proxy", async () => {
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
    const resolver = await kanon.resolver.getAddress();
    const proxy = await vdr.registries.schemaRegistry.getAddress();
    const next = await (await ethers.deployContract("KanonSchemaRegistry")).getAddress();
    const base = { contract: "KanonSchemaRegistry" as const, proxy, implementation: next, commit: COMMIT, resolver };

    await expect(buildUpgradeProposal(base)).to.be.rejectedWith(/is not the resolver .* or the info or a registry of a VDR registered in it/);
    await registerVdrViaKanon(kanon, vdr, "https://wyedu.example/vdr.json", [m1, m2]);

    const current = await upgrades.erc1967.getImplementationAddress(proxy);
    const proposal = await buildUpgradeProposal(base);
    expect(proposal.targets).to.deep.equal([proxy]);
    expect(proposal.description).to.match(
      new RegExp(
        `^Upgrade KanonSchemaRegistry \\(VDR wyedu schemaRegistry\\) ${proxy} from ${current} to ${next} \\(commit ${COMMIT}, build-info [0-9a-f]{32}\\)$`,
      ),
    );
    await proposeAndExecute(kanon.governor, proposal.targets, proposal.values, proposal.calldatas, proposal.description, [m1, m2]);
    expect(await upgrades.erc1967.getImplementationAddress(proxy)).to.equal(next);

    const wrong = await (await ethers.deployContract("KanonOrgRegistry")).getAddress();
    await expect(buildUpgradeProposal({ ...base, implementation: wrong })).to.be.rejectedWith(/is not this checkout's .*KanonSchemaRegistry build/);
    await expect(buildUpgradeProposal({ ...base, commit: "main" })).to.be.rejectedWith(/full lowercase sha/);
    expect(() => requireCleanCheckoutAt("0".repeat(40))).to.throw();

    const did = await vdr.registries.didRegistry.getAddress();
    await expect(buildUpgradeProposal({ contract: "KanonOrgRegistry", proxy: did, implementation: wrong, commit: COMMIT, resolver })).to.be.rejectedWith(
      new RegExp(`${did} is the VDR wyedu didRegistry, a KanonDidRegistry, not a KanonOrgRegistry`),
    );
    await expect(buildUpgradeProposal({ ...base, resolver: did })).to.be.rejectedWith(/is not a Kanon resolver/);

    const info = await vdr.info.getAddress();
    expect(await proxyRole(resolver, resolver)).to.deep.equal({ contract: "KanonResolverRegistry", label: "Kanon resolver" });
    expect(await proxyRole(resolver, info)).to.deep.equal({ contract: "KanonVdrInfo", label: "VDR wyedu info" });
    for (const [field, contract] of [
      ["orgRegistry", "KanonOrgRegistry"],
      ["didRegistry", "KanonDidRegistry"],
      ["credDefRegistry", "KanonCredDefRegistry"],
      ["revocationRegistry", "KanonRevocationRegistry"],
    ] as const) {
      const address = await vdr.registries[field].getAddress();
      expect(await proxyRole(resolver, address)).to.deep.equal({ contract, label: `VDR wyedu ${field}` });
    }
    expect(await proxyRole(resolver, await kanon.timelock.getAddress())).to.equal(null);
  });
});
