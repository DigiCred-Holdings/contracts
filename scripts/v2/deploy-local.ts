import { ethers, network } from "hardhat";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { deployKanon, deployVdr, registerVdrViaKanon } from "./deploy";
import { DEPLOY_ALLOWLIST_ADDRESS, requireDeployableChain, requireVerifierAllowed } from "./lib";

const VOTING = { votingDelay: 1, votingPeriod: 5, timelockDelay: 1 };
const VDR_QUORUM_PERCENT = 51;

async function main(): Promise<void> {
  const [, memberA, memberB, memberC, pauser] = await ethers.getSigners();
  const voters = [memberA, memberB, memberC];
  const members = await Promise.all(voters.map((s) => s.getAddress()));
  const kanonMembers = members.slice(0, 2);
  const pauserAddress = await pauser.getAddress();

  // this script always deploys the dev verifier, so refuse a non dev chain before anything is deployed
  requireVerifierAllowed(true, await requireDeployableChain(ethers.provider));
  const kanon = await deployKanon({ ...VOTING, pauser: pauserAddress, members: kanonMembers });
  const verifier = await ethers.deployContract("KanonNrVerifierV2");
  await verifier.waitForDeployment();
  const vdr = await deployVdr({
    ...VOTING,
    quorumPercent: VDR_QUORUM_PERCENT,
    kanon,
    name: "wyedu",
    governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
    governanceOrgName: "Wyoming Education Governance",
    endpoint: "https://governance.wyedu.example",
    members,
    pauser: pauserAddress,
    verifier: await verifier.getAddress(),
  });
  await registerVdrViaKanon(kanon, vdr, "", [memberA]);

  const chainId = (await ethers.provider.getNetwork()).chainId.toString();
  const out = {
    chainId,
    network: network.name,
    resolverRegistry: await kanon.resolver.getAddress(),
    poseidonT4: await kanon.hasher.getAddress(),
    nrVerifier: await verifier.getAddress(),
    deployAllowlist: kanon.deployAllowlistHandedOver ? DEPLOY_ALLOWLIST_ADDRESS : null,
    kanon: {
      membership: await kanon.membership.getAddress(),
      timelock: await kanon.timelock.getAddress(),
      governor: await kanon.governor.getAddress(),
    },
    vdrs: {
      [vdr.name]: {
        info: await vdr.info.getAddress(),
        membership: await vdr.membership.getAddress(),
        timelock: await vdr.timelock.getAddress(),
        governor: await vdr.governor.getAddress(),
        orgRegistry: await vdr.registries.orgRegistry.getAddress(),
        didRegistry: await vdr.registries.didRegistry.getAddress(),
        schemaRegistry: await vdr.registries.schemaRegistry.getAddress(),
        credDefRegistry: await vdr.registries.credDefRegistry.getAddress(),
        revocationRegistry: await vdr.registries.revocationRegistry.getAddress(),
      },
    },
  };

  const dir = join(__dirname, "..", "..", "deployments", "v2");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${chainId}.json`), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
