import { expect } from "chai";
import hre, { ethers, network, upgrades } from "hardhat";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { deployKanon, deployVdr, registerVdrViaKanon } from "../../scripts/v2/deploy";
import { proposeAndExecute } from "../../scripts/v2/lib";
import { buildUpgradeProposal, proxyRole, requireCleanCheckoutAt, resolveUpgradeRef } from "../../scripts/v2/propose-upgrade";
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

    const revocations = await vdr.registries.revocationRegistry.getAddress();
    const revocationsNext = await (await ethers.deployContract("KanonRevocationRegistry")).getAddress();
    const upgrade = { contract: "KanonRevocationRegistry" as const, proxy: revocations, implementation: revocationsNext, commit: COMMIT, resolver };
    expect((await buildUpgradeProposal(upgrade)).targets).to.deep.equal([revocations]);
    const undated = await ethers.provider.getCode(await upgrades.erc1967.getImplementationAddress(did));
    const running = await upgrades.erc1967.getImplementationAddress(revocations);
    const dated = await ethers.provider.getCode(running);
    await network.provider.send("hardhat_setCode", [running, undated]);
    await expect(buildUpgradeProposal(upgrade)).to.be.rejectedWith(/keeps a revocation list without dates and can't be upgraded/);
    await network.provider.send("hardhat_setCode", [running, dated]);
  });

  it("refuses an upgrade whose proxy does not run the build of the upgrade-refs release the layout was checked against", async () => {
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
    await registerVdrViaKanon(kanon, vdr, "", [m1, m2]);
    const resolver = await kanon.resolver.getAddress();
    const proxy = await vdr.registries.schemaRegistry.getAddress();
    const current = await upgrades.erc1967.getImplementationAddress(proxy);
    const next = await (await ethers.deployContract("KanonSchemaRegistry")).getAddress();
    const base = { contract: "KanonSchemaRegistry" as const, proxy, implementation: next, commit: COMMIT, resolver };

    const fqn = "contracts/v2/registries/KanonSchemaRegistry.sol:KanonSchemaRegistry";
    const [source, name] = fqn.split(":");
    const deployed = (await hre.artifacts.getBuildInfo(fqn))!.output.contracts[source][name].evm.deployedBytecode;
    const dir = mkdtempSync(join(tmpdir(), "kanon-refs-"));
    try {
      const release = (ref: string, object: string): void => {
        mkdirSync(join(dir, ref));
        const info = { output: { contracts: { [source]: { [name]: { evm: { deployedBytecode: { ...deployed, object } } } } } } };
        writeFileSync(join(dir, ref, "build-info.json"), JSON.stringify(info));
      };
      release("2.0.0", deployed.object);
      release("2.0.1", deployed.object.slice(0, -2) + (deployed.object.endsWith("00") ? "01" : "00"));

      const stale = { dir, name: "2.0.1" };
      await expect(buildUpgradeProposal({ ...base, ref: stale })).to.be.rejectedWith(
        new RegExp(`${proxy} runs ${current}, which is not the ${fqn} build in upgrade-refs/2.0.1`),
      );
      const proposal = await buildUpgradeProposal({ ...base, ref: { dir, name: "2.0.0" } });
      expect(proposal.description).to.match(/, layout checked against upgrade-refs\/2\.0\.0\)$/);

      release("2.0.10", deployed.object);
      const saved = { dir: process.env.KANON_UPGRADE_REFS_DIR, ref: process.env.KANON_UPGRADE_REF };
      try {
        process.env.KANON_UPGRADE_REFS_DIR = dir;
        delete process.env.KANON_UPGRADE_REF;
        expect(resolveUpgradeRef()).to.deep.equal({ dir, name: "2.0.10" });
        process.env.KANON_UPGRADE_REF = "2.0.1";
        expect(resolveUpgradeRef()).to.deep.equal({ dir, name: "2.0.1" });
        process.env.KANON_UPGRADE_REF = "9.9.9";
        expect(() => resolveUpgradeRef()).to.throw(/no build-info at/);
      } finally {
        for (const [key, value] of [["KANON_UPGRADE_REFS_DIR", saved.dir], ["KANON_UPGRADE_REF", saved.ref]] as const) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
