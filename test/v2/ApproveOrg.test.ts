import { expect } from "chai";
import { ethers } from "hardhat";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { VdrAddresses, addOrg, approveDid, orgIdBytes, requireDevChain } from "../../scripts/v2/approve-org";
import { deployKanon, deployVdr } from "../../scripts/v2/deploy";
import { KanonDidRegistry, KanonOrgRegistry } from "../../typechain-types";
import { Status, deployMockVerifier, minimalDidDoc } from "./helpers";

const TIMING = { votingDelay: 1, votingPeriod: 5, timelockDelay: 60 };

describe("v2 approve-org", function () {
  let vdr: VdrAddresses;
  let orgs: KanonOrgRegistry;
  let dids: KanonDidRegistry;
  let voters: HardhatEthersSigner[];
  let admin: HardhatEthersSigner;

  beforeEach(async () => {
    const signers = await ethers.getSigners();
    voters = signers.slice(1, 4);
    admin = signers[6];
    const members = voters.map((v) => v.address);
    const pauser = signers[5].address;
    const kanon = await deployKanon({ ...TIMING, pauser, members });
    const d = await deployVdr({
      ...TIMING,
      quorumPercent: 51,
      kanon,
      name: "wyotest",
      governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
      governanceOrgName: "Test Governance",
      endpoint: "https://governance.example",
      members,
      pauser,
      verifier: await (await deployMockVerifier()).getAddress(),
    });
    orgs = d.registries.orgRegistry as unknown as KanonOrgRegistry;
    dids = d.registries.didRegistry as unknown as KanonDidRegistry;
    vdr = { governor: await d.governor.getAddress(), orgRegistry: await orgs.getAddress(), didRegistry: await dids.getAddress() };
  });

  it("adds an org, then approves the DID it registered", async () => {
    const orgId = await addOrg(vdr, admin.address, "Dev Clinic", voters);
    const id = orgIdBytes(orgId);
    expect(await orgs.orgOf(admin.address)).to.equal(id);
    expect(await orgs.statusOf(id)).to.equal(Status.APPROVED);

    await expect(approveDid(vdr, orgId, voters)).to.be.rejectedWith("not PENDING");
    await dids.connect(admin).registerDid(id, minimalDidDoc());
    expect((await dids.stateOf(id))[0]).to.equal(Status.PENDING);
    await approveDid(vdr, orgId, voters);
    expect((await dids.stateOf(id))[0]).to.equal(Status.APPROVED);
    await expect(approveDid(vdr, orgId, voters)).to.be.rejectedWith("not PENDING");
  });

  it("refuses an address that already has an org, a bad address and a single voter", async () => {
    await addOrg(vdr, admin.address, "Dev Clinic", voters);
    await expect(addOrg(vdr, admin.address, "Again", voters)).to.be.rejectedWith("already belongs to org");
    await expect(addOrg(vdr, "0x1234", "Bad", voters)).to.be.rejectedWith("not an address");
    await expect(addOrg(vdr, voters[0].address, "Alone", [voters[0]])).to.be.rejectedWith("distinct voters");
  });

  it("refuses production and malformed org ids", () => {
    expect(() => requireDevChain(55055n)).to.throw("each member votes with their own key");
    expect(() => requireDevChain(55056n)).not.to.throw();
    expect(() => orgIdBytes("3F2504E0-4F89-41D3-9A0C-0305E82C3301")).to.throw("not a lowercase uuid v4");
  });
});
