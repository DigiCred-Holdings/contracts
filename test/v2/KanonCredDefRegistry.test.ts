import { expect } from "chai";
import { ethers } from "hardhat";
import { FunctionFragment } from "ethers";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

import {
  ALL_CAPS,
  Registries,
  SchemaKind,
  Status,
  addMember,
  addressWord,
  deployRegistries,
  erc7201Slot,
  expectPauseRoles,
  expectUpgradeOnlyByUpgrader,
  minimalDidDoc,
  registerApprovedDid,
  registerOrg,
  skipUnderCoverage,
  slotOffset,
  storageAt,
  unpause,
  uuidV4,
} from "./helpers";

const VALUE = ethers.toUtf8Bytes('{"primary":{"n":"1","s":"2","r":{"a":"3"},"rctxt":"4","z":"5"}}');
const MAX_VALUE = 98304;
const NO_REV = "0x" + "00".repeat(16);
const BLOCK_GAS = 100_000_000n;
const GAS_BUDGET = (BLOCK_GAS * 8n) / 10n;

function decimal2048(seed: number): string {
  let out = "";
  let x = BigInt(seed) * 6364136223846793005n + 1442695040888963407n;
  while (out.length < 617) {
    x = (x * 6364136223846793005n + 1442695040888963407n) % (1n << 64n);
    out += x.toString().padStart(20, "0");
  }
  return "9" + out.slice(1, 617);
}

function point(seed: number, coords: number): string {
  const parts: string[] = [];
  for (let i = 0; i < coords; i++) parts.push(`1 ${ethers.keccak256(ethers.toBeHex(seed * 31 + i, 32)).slice(2).toUpperCase()}`);
  return parts.join(" ") + " 2 095E45DDF417D05FB10933FFC63D474548B7FFFF7888802F07FFFFFF7D07A8A8";
}

// Same shape and number sizes as an anoncreds-rs CL cred def value: one 2048-bit decimal per attribute in primary.r.
function syntheticCredDefValue(attrCount: number): Uint8Array {
  const r: Record<string, string> = { master_secret: decimal2048(0) };
  for (let i = 0; i < attrCount; i++) r[`attr_${String(i).padStart(3, "0")}`] = decimal2048(i + 1);
  const g1 = ["g", "h", "h0", "h1", "h2", "htilde", "pk"];
  const g2 = ["g_dash", "h_cap", "u", "y"];
  const revocation: Record<string, string> = {};
  g1.forEach((k, i) => (revocation[k] = point(i, 2)));
  g2.forEach((k, i) => (revocation[k] = point(100 + i, 4)));
  const value = {
    primary: { n: decimal2048(1001), s: decimal2048(1002), r, rctxt: decimal2048(1003), z: decimal2048(1004) },
    revocation,
  };
  return ethers.toUtf8Bytes(JSON.stringify(value));
}

describe("KanonCredDefRegistry", function () {
  let reg: Registries;
  let issuerAdmin: HardhatEthersSigner;
  let issuerMember: HardhatEthersSigner;
  let issuerOrg: string;
  let governedId: string;
  let ownSchemaId: string;

  async function setup(): Promise<Registries> {
    return deployRegistries();
  }

  beforeEach(async function () {
    reg = await loadFixture(setup);
    [issuerAdmin, issuerMember] = reg.others;
    issuerOrg = await registerOrg(reg, issuerAdmin);
    await registerApprovedDid(reg, issuerAdmin, issuerOrg);
    await addMember(reg, issuerAdmin, issuerOrg, issuerMember);
    governedId = uuidV4();
    await reg.schemas.connect(reg.roles.governance).registerGovernedSchema(governedId, "Transcript", "1.0", ["gpa"]);
    await reg.schemas.connect(reg.roles.governance).setGrant(reg.governanceOrgId, governedId, issuerOrg, Status.APPROVED);
    ownSchemaId = uuidV4();
    await reg.schemas.connect(issuerMember).registerOrgSchema(issuerOrg, ownSchemaId, "Badge", "1.0", ["level"]);
  });

  async function credDef(schemaOwner = reg.governanceOrgId, schemaId = governedId, revRegId = uuidV4()): Promise<string> {
    const id = uuidV4();
    await reg.credDefs.connect(issuerMember).registerCredDef(issuerOrg, id, schemaOwner, schemaId, "default", VALUE, revRegId);
    return id;
  }

  describe("registerCredDef", function () {
    it("registers from a granted governed schema", async function () {
      const { credDefs, governanceOrgId } = reg;
      const id = uuidV4();
      const revRegId = uuidV4();
      const hash = ethers.keccak256(VALUE);
      await expect(credDefs.connect(issuerMember).registerCredDef(issuerOrg, id, governanceOrgId, governedId, "default", VALUE, revRegId))
        .to.emit(credDefs, "CredDefRegistered")
        .withArgs(issuerOrg, id, governanceOrgId, governedId, "default", hash, revRegId);
      const cd = await credDefs.getCredDef(issuerOrg, id);
      expect(cd.issuerOrgId).to.equal(issuerOrg);
      expect(cd.status).to.equal(Status.APPROVED);
      expect(cd.value).to.equal(ethers.hexlify(VALUE));
      expect(cd.valueHash).to.equal(hash);
      expect(cd.revRegId).to.equal(revRegId);
      expect(cd.createdAt).to.equal(cd.changedAt);
      expect(await credDefs.exists(issuerOrg, id)).to.equal(true);
      expect(await credDefs.signatureType()).to.equal("CL");
    });

    it("registers from its own ORG_OWNED schema without a grant", async function () {
      const id = await credDef(issuerOrg, ownSchemaId, NO_REV);
      expect((await reg.credDefs.getCredDef(issuerOrg, id)).revRegId).to.equal(NO_REV);
    });

    it("needs a member of an APPROVED org with canIssue", async function () {
      const { credDefs, orgs, roles, others, governanceOrgId } = reg;
      await expect(
        credDefs.connect(others[5]).registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV),
      )
        .to.be.revertedWithCustomError(credDefs, "NotOrgMember")
        .withArgs(issuerOrg, others[5].address);
      const noIssue = await registerOrg(reg, others[5], { ...ALL_CAPS, canIssue: false });
      await reg.schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, noIssue, Status.APPROVED);
      await expect(
        credDefs.connect(others[5]).registerCredDef(noIssue, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV),
      )
        .to.be.revertedWithCustomError(credDefs, "MissingCapability")
        .withArgs(noIssue);
      await orgs.connect(roles.governance).setOrgStatus(issuerOrg, Status.SUSPENDED);
      await expect(
        credDefs.connect(issuerMember).registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV),
      )
        .to.be.revertedWithCustomError(credDefs, "OrgNotApproved")
        .withArgs(issuerOrg);
    });

    it("rejects a bad or duplicate id", async function () {
      const { credDefs, governanceOrgId } = reg;
      const issuer = credDefs.connect(issuerMember);
      await expect(
        issuer.registerCredDef(issuerOrg, "0x" + "00".repeat(16), governanceOrgId, governedId, "t", VALUE, NO_REV),
      ).to.be.revertedWithCustomError(credDefs, "InvalidUuid");
      const id = await credDef();
      await expect(issuer.registerCredDef(issuerOrg, id, governanceOrgId, governedId, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "CredDefExists")
        .withArgs(issuerOrg, id);
    });

    it("checks tag and value sizes", async function () {
      const { credDefs, governanceOrgId } = reg;
      const issuer = credDefs.connect(issuerMember);
      const reg_ = (tag: string, value: Uint8Array | string) =>
        issuer.registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, tag, value, NO_REV);
      await expect(reg_("", VALUE)).to.be.revertedWithCustomError(credDefs, "InvalidTag");
      await expect(reg_("t".repeat(65), VALUE)).to.be.revertedWithCustomError(credDefs, "InvalidTag");
      await expect(reg_("t", "0x")).to.be.revertedWithCustomError(credDefs, "InvalidValue");
      await expect(reg_("t", new Uint8Array(MAX_VALUE + 1))).to.be.revertedWithCustomError(credDefs, "InvalidValue");
      await reg_("t".repeat(64), new Uint8Array(8192).fill(0x61));
    });

    it("accepts a value at the full cap within the gas budget", async function () {
      skipUnderCoverage(this);
      const { credDefs, governanceOrgId } = reg;
      const id = uuidV4();
      const value = new Uint8Array(MAX_VALUE).fill(0x61);
      const tx = await credDefs
        .connect(issuerMember)
        .registerCredDef(issuerOrg, id, governanceOrgId, governedId, "t".repeat(64), value, uuidV4(), { gasLimit: BLOCK_GAS });
      const receipt = await tx.wait();
      expect(receipt!.gasUsed).to.be.lessThan(GAS_BUDGET);
      expect((await credDefs.getCredDef(issuerOrg, id)).value).to.equal(ethers.hexlify(value));
    });

    it("fits a cred def for a schema with the maximum 125 attributes", async function () {
      skipUnderCoverage(this);
      const { credDefs, schemas, roles, governanceOrgId } = reg;
      const attrs = Array.from({ length: 125 }, (_, i) => `attr_${String(i).padStart(3, "0")}`);
      const schemaId = uuidV4();
      await schemas.connect(roles.governance).registerGovernedSchema(schemaId, "Wide", "1.0", attrs);
      await schemas.connect(roles.governance).setGrant(governanceOrgId, schemaId, issuerOrg, Status.APPROVED);
      const value = syntheticCredDefValue(125);
      expect(value.length).to.be.greaterThan(80_000);
      const tx = await credDefs
        .connect(issuerMember)
        .registerCredDef(issuerOrg, uuidV4(), governanceOrgId, schemaId, "default", value, NO_REV, { gasLimit: BLOCK_GAS });
      expect((await tx.wait())!.gasUsed).to.be.lessThan(GAS_BUDGET);
    });

    it("needs an APPROVED schema and an APPROVED grant", async function () {
      const { credDefs, schemas, roles, governanceOrgId, others } = reg;
      const issuer = credDefs.connect(issuerMember);
      const missing = uuidV4();
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), governanceOrgId, missing, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "SchemaNotFound")
        .withArgs(governanceOrgId, missing);

      const ungranted = uuidV4();
      await schemas.connect(roles.governance).registerGovernedSchema(ungranted, "x", "1", ["a"]);
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), governanceOrgId, ungranted, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "GrantNotApproved")
        .withArgs(governanceOrgId, ungranted, issuerOrg);

      await schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, issuerOrg, Status.SUSPENDED);
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "GrantNotApproved");
      await schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, issuerOrg, Status.APPROVED);

      await schemas.connect(roles.governance).setSchemaStatus(governanceOrgId, governedId, Status.SUSPENDED);
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "SchemaNotApproved")
        .withArgs(governanceOrgId, governedId);

      const otherOrg = await registerOrg(reg, others[5]);
      const foreign = uuidV4();
      await schemas.connect(others[5]).registerOrgSchema(otherOrg, foreign, "x", "1", ["a"]);
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), otherOrg, foreign, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "GrantNotApproved")
        .withArgs(otherOrg, foreign, issuerOrg);
      await schemas.connect(others[5]).setGrant(otherOrg, foreign, issuerOrg, Status.APPROVED);
      await issuer.registerCredDef(issuerOrg, uuidV4(), otherOrg, foreign, "t", VALUE, NO_REV);
    });
  });

  describe("issuer DID", function () {
    it("registerCredDef needs the issuer DID APPROVED", async function () {
      const { credDefs, dids, roles, others, governanceOrgId, schemas } = reg;
      const fresh = await registerOrg(reg, others[5]);
      await schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, fresh, Status.APPROVED);
      const register = () =>
        credDefs.connect(others[5]).registerCredDef(fresh, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV);
      await expect(register()).to.be.revertedWithCustomError(credDefs, "DidNotApproved").withArgs(fresh);
      await dids.connect(others[5]).registerDid(fresh, minimalDidDoc());
      await expect(register()).to.be.revertedWithCustomError(credDefs, "DidNotApproved").withArgs(fresh);
      await dids.connect(roles.governance).setDidStatus(fresh, Status.APPROVED);
      await register();
      for (const status of [Status.SUSPENDED, Status.ARCHIVED]) {
        await dids.connect(roles.governance).setDidStatus(fresh, status);
        await expect(register()).to.be.revertedWithCustomError(credDefs, "DidNotApproved").withArgs(fresh);
        if (status === Status.SUSPENDED) await dids.connect(roles.governance).setDidStatus(fresh, Status.APPROVED);
      }
    });
  });

  describe("revocation pointer", function () {
    it("stores revRegId, emits it and serves revocationOf and credDefOfRevReg", async function () {
      const { credDefs, governanceOrgId } = reg;
      const id = uuidV4();
      const revRegId = uuidV4();
      await expect(credDefs.connect(issuerMember).registerCredDef(issuerOrg, id, governanceOrgId, governedId, "t", VALUE, revRegId))
        .to.emit(credDefs, "CredDefRegistered")
        .withArgs(issuerOrg, id, governanceOrgId, governedId, "t", ethers.keccak256(VALUE), revRegId);
      expect(await credDefs.revocationOf(issuerOrg, id)).to.deep.equal([BigInt(Status.APPROVED), revRegId]);
      expect(await credDefs.credDefOfRevReg(issuerOrg, revRegId)).to.equal(id);
      expect(await credDefs.credDefOfRevReg(issuerOrg, uuidV4())).to.equal(NO_REV);
      expect(await credDefs.credDefOfRevReg(reg.governanceOrgId, revRegId)).to.equal(NO_REV);

      await credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.ARCHIVED);
      expect(await credDefs.revocationOf(issuerOrg, id)).to.deep.equal([BigInt(Status.ARCHIVED), revRegId]);
      expect((await credDefs.getCredDef(issuerOrg, id)).revRegId).to.equal(revRegId);
    });

    it("zero means not revocable and needs no uuid", async function () {
      const id = await credDef(reg.governanceOrgId, governedId, NO_REV);
      expect(await reg.credDefs.revocationOf(issuerOrg, id)).to.deep.equal([BigInt(Status.APPROVED), NO_REV]);
      await credDef(reg.governanceOrgId, governedId, NO_REV);
    });

    it("revocationOf reverts for a missing cred def", async function () {
      const missing = uuidV4();
      await expect(reg.credDefs.revocationOf(issuerOrg, missing))
        .to.be.revertedWithCustomError(reg.credDefs, "CredDefNotFound")
        .withArgs(issuerOrg, missing);
    });

    it("revRegId is a uuid v4 and unique per issuer", async function () {
      const { credDefs, governanceOrgId, schemas, roles, others } = reg;
      const issuer = credDefs.connect(issuerMember);
      const notV4 = "0x" + "11".repeat(16);
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, notV4))
        .to.be.revertedWithCustomError(credDefs, "InvalidUuid")
        .withArgs(notV4);
      const revRegId = uuidV4();
      const first = await credDef(governanceOrgId, governedId, revRegId);
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, revRegId))
        .to.be.revertedWithCustomError(credDefs, "RevRegIdTaken")
        .withArgs(issuerOrg, revRegId);
      await expect(issuer.registerCredDef(issuerOrg, uuidV4(), issuerOrg, ownSchemaId, "t", VALUE, revRegId))
        .to.be.revertedWithCustomError(credDefs, "RevRegIdTaken");
      expect(await credDefs.credDefOfRevReg(issuerOrg, revRegId)).to.equal(first);

      const otherIssuer = await registerOrg(reg, others[5]);
      await registerApprovedDid(reg, others[5], otherIssuer);
      await schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, otherIssuer, Status.APPROVED);
      const otherCredDef = uuidV4();
      await credDefs.connect(others[5]).registerCredDef(otherIssuer, otherCredDef, governanceOrgId, governedId, "t", VALUE, revRegId);
      expect(await credDefs.credDefOfRevReg(otherIssuer, revRegId)).to.equal(otherCredDef);
      expect(await credDefs.credDefOfRevReg(issuerOrg, revRegId)).to.equal(first);
    });

    it("a revRegId held by a failed registration stays free", async function () {
      const { credDefs, governanceOrgId } = reg;
      const revRegId = uuidV4();
      await expect(
        credDefs.connect(issuerMember).registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "", VALUE, revRegId),
      ).to.be.revertedWithCustomError(credDefs, "InvalidTag");
      expect(await credDefs.credDefOfRevReg(issuerOrg, revRegId)).to.equal(NO_REV);
      await credDef(governanceOrgId, governedId, revRegId);
    });

    it("has no setter, so revRegId never changes after registration", async function () {
      const fns = reg.credDefs.interface.fragments
        .filter((f): f is FunctionFragment => f instanceof FunctionFragment)
        .map((f) => f.name);
      expect(fns.filter((n) => /revreg|revocation/i.test(n)).sort()).to.deep.equal(["credDefOfRevReg", "revocationOf"]);
      const revRegId = uuidV4();
      const id = await credDef(reg.governanceOrgId, governedId, revRegId);
      await reg.credDefs.connect(reg.roles.governance).setCredDefStatus(issuerOrg, id, Status.SUSPENDED);
      await reg.credDefs.connect(reg.roles.governance).setCredDefStatus(issuerOrg, id, Status.APPROVED);
      expect((await reg.credDefs.revocationOf(issuerOrg, id))[1]).to.equal(revRegId);
    });

    it("a revocable cred def allows at most 16 schema attributes", async function () {
      const { credDefs, schemas, roles, governanceOrgId } = reg;
      expect(await credDefs.MAX_REVOCABLE_ATTRS()).to.equal(16n);
      const sixteen = uuidV4();
      const seventeen = uuidV4();
      await schemas.connect(roles.governance).registerGovernedSchema(sixteen, "S16", "1", Array.from({ length: 16 }, (_, i) => `a${i}`));
      await schemas.connect(roles.governance).registerGovernedSchema(seventeen, "S17", "1", Array.from({ length: 17 }, (_, i) => `a${i}`));
      for (const id of [sixteen, seventeen]) {
        await schemas.connect(roles.governance).setGrant(governanceOrgId, id, issuerOrg, Status.APPROVED);
      }
      await credDef(governanceOrgId, sixteen, uuidV4());
      await expect(credDefs.connect(issuerMember).registerCredDef(issuerOrg, uuidV4(), governanceOrgId, seventeen, "t", VALUE, uuidV4()))
        .to.be.revertedWithCustomError(credDefs, "TooManyAttributesForRevocation")
        .withArgs(17, 16);
      await credDef(governanceOrgId, seventeen, NO_REV);
    });
  });

  describe("authorization", function () {
    it("reports every layer and needs all but the grant trusted", async function () {
      const { credDefs, schemas, orgs, roles, governanceOrgId } = reg;
      const id = await credDef();
      let a = await credDefs.authorization(issuerOrg, id);
      expect([a.credDef, a.issuerOrg, a.did, a.schema, a.grant, a.schemaOwnerOrg]).to.deep.equal(
        Array(6).fill(BigInt(Status.APPROVED)),
      );
      expect(a.schemaKind).to.equal(SchemaKind.GOVERNED);
      expect(a.authorized).to.equal(true);

      await schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, issuerOrg, Status.SUSPENDED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.grant).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(true);
      await schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, issuerOrg, Status.APPROVED);

      await schemas.connect(roles.governance).setSchemaStatus(governanceOrgId, governedId, Status.SUSPENDED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.schema).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(false);
      await schemas.connect(roles.governance).setSchemaStatus(governanceOrgId, governedId, Status.APPROVED);

      await orgs.connect(roles.governance).setOrgStatus(issuerOrg, Status.SUSPENDED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.issuerOrg).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(true);
      await orgs.connect(roles.governance).setOrgStatus(issuerOrg, Status.APPROVED);

      await credDefs.connect(roles.governance).setCredDefStatus(issuerOrg, id, Status.SUSPENDED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.credDef).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(false);
    });

    it("a grant revoked after registration keeps the cred def authorized but blocks new ones", async function () {
      const { credDefs, schemas, roles, governanceOrgId } = reg;
      const id = await credDef();
      await schemas.connect(roles.governance).setGrant(governanceOrgId, governedId, issuerOrg, Status.REVOKED);
      const a = await credDefs.authorization(issuerOrg, id);
      expect(a.grant).to.equal(Status.REVOKED);
      expect(a.authorized).to.equal(true);
      await expect(credDefs.connect(issuerMember).registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "GrantNotApproved")
        .withArgs(governanceOrgId, governedId, issuerOrg);
    });

    it("needs the schema owner org to be trusted, and a suspended owner keeps it", async function () {
      const { credDefs, schemas, orgs, roles, others } = reg;
      const ownerAdmin = others[5];
      const ownerOrg = await registerOrg(reg, ownerAdmin);
      const schemaId = uuidV4();
      await schemas.connect(ownerAdmin).registerOrgSchema(ownerOrg, schemaId, "Badge", "1.0", ["level"]);
      await schemas.connect(ownerAdmin).setGrant(ownerOrg, schemaId, issuerOrg, Status.APPROVED);
      const id = await credDef(ownerOrg, schemaId);
      expect((await credDefs.authorization(issuerOrg, id)).authorized).to.equal(true);

      const cases: [number, boolean][] = [
        [Status.SUSPENDED, true],
        [Status.REVOKED, false],
      ];
      for (const [status, authorized] of cases) {
        await orgs.connect(roles.governance).setOrgStatus(ownerOrg, status);
        const a = await credDefs.authorization(issuerOrg, id);
        expect(a.schemaOwnerOrg).to.equal(status);
        expect([a.credDef, a.issuerOrg, a.schema, a.grant]).to.deep.equal(Array(4).fill(BigInt(Status.APPROVED)));
        expect(a.authorized, `owner ${status}`).to.equal(authorized);
      }
    });

    it("registerCredDef reverts while the schema owner org is SUSPENDED, even with an APPROVED grant", async function () {
      const { credDefs, schemas, orgs, roles, others } = reg;
      const ownerAdmin = others[5];
      const ownerOrg = await registerOrg(reg, ownerAdmin);
      const schemaId = uuidV4();
      await schemas.connect(ownerAdmin).registerOrgSchema(ownerOrg, schemaId, "Badge", "1.0", ["level"]);
      await schemas.connect(ownerAdmin).setGrant(ownerOrg, schemaId, issuerOrg, Status.APPROVED);
      await orgs.connect(roles.governance).setOrgStatus(ownerOrg, Status.SUSPENDED);
      expect(await schemas.grantStatusOf(ownerOrg, schemaId, issuerOrg)).to.equal(Status.APPROVED);
      await expect(credDefs.connect(issuerMember).registerCredDef(issuerOrg, uuidV4(), ownerOrg, schemaId, "t", VALUE, NO_REV))
        .to.be.revertedWithCustomError(credDefs, "OrgNotApproved")
        .withArgs(ownerOrg);
      await orgs.connect(roles.governance).setOrgStatus(ownerOrg, Status.APPROVED);
      await credDef(ownerOrg, schemaId);
    });

    it("includes the issuer org DID layer, which must be APPROVED, SUSPENDED or ARCHIVED", async function () {
      const { credDefs, dids, roles } = reg;
      const id = await credDef();
      const gov = dids.connect(roles.governance);
      const cases: [number, boolean][] = [
        [Status.SUSPENDED, true],
        [Status.APPROVED, true],
        [Status.ARCHIVED, true],
        [Status.REVOKED, false],
      ];
      for (const [status, authorized] of cases) {
        await gov.setDidStatus(issuerOrg, status);
        const a = await credDefs.authorization(issuerOrg, id);
        expect(a.did).to.equal(status);
        expect([a.credDef, a.issuerOrg, a.schema, a.grant]).to.deep.equal(Array(4).fill(BigInt(Status.APPROVED)));
        expect(a.authorized, `did ${status}`).to.equal(authorized);
      }
    });

    it("reports the governance org as the owner of a GOVERNED schema", async function () {
      const { credDefs, orgs, governanceOrgId } = reg;
      const id = await credDef();
      const a = await credDefs.authorization(issuerOrg, id);
      expect(a.schemaOwnerOrg).to.equal(await orgs.statusOf(governanceOrgId));
    });

    it("ARCHIVED layers and a SUSPENDED issuer keep past credentials valid, REVOKED does not", async function () {
      const { credDefs, schemas, orgs, roles, governanceOrgId } = reg;
      const archivedCredDef = await credDef();
      await credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, archivedCredDef, Status.ARCHIVED);
      let a = await credDefs.authorization(issuerOrg, archivedCredDef);
      expect(a.credDef).to.equal(Status.ARCHIVED);
      expect(a.authorized).to.equal(true);

      const id = await credDef();
      await schemas.connect(roles.governance).setSchemaStatus(governanceOrgId, governedId, Status.ARCHIVED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.schema).to.equal(Status.ARCHIVED);
      expect(a.authorized).to.equal(true);

      await orgs.connect(roles.governance).setOrgStatus(issuerOrg, Status.ARCHIVED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.issuerOrg).to.equal(Status.ARCHIVED);
      expect(a.authorized).to.equal(true);

      await credDefs.connect(roles.governance).setCredDefStatus(issuerOrg, archivedCredDef, Status.REVOKED);
      expect((await credDefs.authorization(issuerOrg, archivedCredDef)).authorized).to.equal(false);
      await orgs.connect(roles.governance).setOrgStatus(issuerOrg, Status.REVOKED);
      expect((await credDefs.authorization(issuerOrg, id)).authorized).to.equal(false);
    });

    it("an ORG_OWNED schema counts as granted to its owner", async function () {
      const id = await credDef(issuerOrg, ownSchemaId);
      const a = await reg.credDefs.authorization(issuerOrg, id);
      expect(a.schemaKind).to.equal(SchemaKind.ORG_OWNED);
      expect(a.grant).to.equal(Status.APPROVED);
      expect(a.authorized).to.equal(true);
    });

    it("reverts for a missing cred def", async function () {
      const missing = uuidV4();
      await expect(reg.credDefs.authorization(issuerOrg, missing))
        .to.be.revertedWithCustomError(reg.credDefs, "CredDefNotFound")
        .withArgs(issuerOrg, missing);
      await expect(reg.credDefs.getCredDef(issuerOrg, missing)).to.be.revertedWithCustomError(reg.credDefs, "CredDefNotFound");
    });
  });

  describe("setCredDefStatus", function () {
    it("governance can make any valid transition", async function () {
      const { credDefs, roles } = reg;
      const id = await credDef();
      const gov = credDefs.connect(roles.governance);
      await expect(gov.setCredDefStatus(issuerOrg, id, Status.SUSPENDED))
        .to.emit(credDefs, "CredDefStatusChanged")
        .withArgs(issuerOrg, id, Status.APPROVED, Status.SUSPENDED);
      await gov.setCredDefStatus(issuerOrg, id, Status.REVOKED);
      await expect(gov.setCredDefStatus(issuerOrg, id, Status.APPROVED))
        .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
        .withArgs(Status.REVOKED, Status.APPROVED);
    });

    it("the issuer admin may only archive", async function () {
      const { credDefs, others } = reg;
      const id = await credDef();
      await expect(credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.SUSPENDED))
        .to.be.revertedWithCustomError(credDefs, "NotAuthorized")
        .withArgs(issuerAdmin.address);
      await expect(credDefs.connect(issuerMember).setCredDefStatus(issuerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(credDefs, "NotAuthorized")
        .withArgs(issuerMember.address);
      await expect(credDefs.connect(others[5]).setCredDefStatus(issuerOrg, id, Status.ARCHIVED)).to.be.revertedWithCustomError(
        credDefs,
        "NotAuthorized",
      );
      await expect(credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.ARCHIVED))
        .to.emit(credDefs, "CredDefStatusChanged")
        .withArgs(issuerOrg, id, Status.APPROVED, Status.ARCHIVED);
      await expect(credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
        .withArgs(Status.ARCHIVED, Status.ARCHIVED);
    });

    it("the issuer admin can't archive a cred def governance suspended", async function () {
      const { credDefs, roles } = reg;
      const id = await credDef();
      const gov = credDefs.connect(roles.governance);
      await gov.setCredDefStatus(issuerOrg, id, Status.SUSPENDED);
      await expect(credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.ARCHIVED);
      const a = await credDefs.authorization(issuerOrg, id);
      expect(a.credDef).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(false);
      await gov.setCredDefStatus(issuerOrg, id, Status.APPROVED);
      await gov.setCredDefStatus(issuerOrg, id, Status.SUSPENDED);
      await expect(gov.setCredDefStatus(issuerOrg, id, Status.ARCHIVED))
        .to.emit(credDefs, "CredDefStatusChanged")
        .withArgs(issuerOrg, id, Status.SUSPENDED, Status.ARCHIVED);
      await gov.setCredDefStatus(issuerOrg, id, Status.REVOKED);
      const revoked = await credDef();
      await gov.setCredDefStatus(issuerOrg, revoked, Status.REVOKED);
      await expect(credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, revoked, Status.ARCHIVED))
        .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
        .withArgs(Status.REVOKED, Status.ARCHIVED);
    });

    it("governance can still revoke a cred def its admin archived", async function () {
      const { credDefs, roles } = reg;
      const id = await credDef();
      await credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.ARCHIVED);
      await expect(credDefs.connect(roles.governance).setCredDefStatus(issuerOrg, id, Status.REVOKED))
        .to.emit(credDefs, "CredDefStatusChanged")
        .withArgs(issuerOrg, id, Status.ARCHIVED, Status.REVOKED);
      for (const to of [Status.APPROVED, Status.SUSPENDED, Status.ARCHIVED]) {
        await expect(credDefs.connect(roles.governance).setCredDefStatus(issuerOrg, id, to))
          .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
          .withArgs(Status.REVOKED, to);
      }
      const other = await credDef();
      await credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, other, Status.ARCHIVED);
      await expect(credDefs.connect(roles.governance).setCredDefStatus(issuerOrg, other, Status.APPROVED))
        .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
        .withArgs(Status.ARCHIVED, Status.APPROVED);
    });

    it("AUTH-006: a governance suspension still lands after the admin archives first, and lifts back to ARCHIVED only", async function () {
      const { credDefs, roles } = reg;
      const id = await credDef();
      const gov = credDefs.connect(roles.governance);
      await credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.ARCHIVED);
      expect((await credDefs.authorization(issuerOrg, id)).authorized).to.equal(true);
      await expect(credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.SUSPENDED))
        .to.be.revertedWithCustomError(credDefs, "NotAuthorized")
        .withArgs(issuerAdmin.address);

      await expect(gov.setCredDefStatus(issuerOrg, id, Status.SUSPENDED))
        .to.emit(credDefs, "CredDefStatusChanged")
        .withArgs(issuerOrg, id, Status.ARCHIVED, Status.SUSPENDED);
      let a = await credDefs.authorization(issuerOrg, id);
      expect(a.credDef).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(false);
      await expect(credDefs.connect(issuerAdmin).setCredDefStatus(issuerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.ARCHIVED);
      await expect(gov.setCredDefStatus(issuerOrg, id, Status.APPROVED))
        .to.be.revertedWithCustomError(credDefs, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.APPROVED);

      await expect(gov.setCredDefStatus(issuerOrg, id, Status.ARCHIVED))
        .to.emit(credDefs, "CredDefStatusChanged")
        .withArgs(issuerOrg, id, Status.SUSPENDED, Status.ARCHIVED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.credDef).to.equal(Status.ARCHIVED);
      expect(a.authorized).to.equal(true);

      await gov.setCredDefStatus(issuerOrg, id, Status.SUSPENDED);
      await gov.setCredDefStatus(issuerOrg, id, Status.REVOKED);
      expect((await credDefs.authorization(issuerOrg, id)).authorized).to.equal(false);

      const plain = await credDef();
      await gov.setCredDefStatus(issuerOrg, plain, Status.SUSPENDED);
      await gov.setCredDefStatus(issuerOrg, plain, Status.ARCHIVED);
      await gov.setCredDefStatus(issuerOrg, plain, Status.SUSPENDED);
      await gov.setCredDefStatus(issuerOrg, plain, Status.ARCHIVED);
      const lifted = await credDef();
      await gov.setCredDefStatus(issuerOrg, lifted, Status.SUSPENDED);
      await expect(gov.setCredDefStatus(issuerOrg, lifted, Status.APPROVED))
        .to.emit(credDefs, "CredDefStatusChanged")
        .withArgs(issuerOrg, lifted, Status.SUSPENDED, Status.APPROVED);
    });

    it("AUTH-006: a governance suspension of an ORG_OWNED schema still lands after its owner archives it", async function () {
      const { credDefs, schemas, roles } = reg;
      const id = await credDef(issuerOrg, ownSchemaId);
      await schemas.connect(issuerAdmin).setSchemaStatus(issuerOrg, ownSchemaId, Status.ARCHIVED);
      expect((await credDefs.authorization(issuerOrg, id)).authorized).to.equal(true);
      await schemas.connect(roles.governance).setSchemaStatus(issuerOrg, ownSchemaId, Status.SUSPENDED);
      let a = await credDefs.authorization(issuerOrg, id);
      expect(a.schema).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(false);
      await schemas.connect(roles.governance).setSchemaStatus(issuerOrg, ownSchemaId, Status.ARCHIVED);
      a = await credDefs.authorization(issuerOrg, id);
      expect(a.schema).to.equal(Status.ARCHIVED);
      expect(a.authorized).to.equal(true);
    });

    it("needs an existing cred def", async function () {
      await expect(reg.credDefs.connect(reg.roles.governance).setCredDefStatus(issuerOrg, uuidV4(), Status.ARCHIVED))
        .to.be.revertedWithCustomError(reg.credDefs, "CredDefNotFound");
    });
  });

  describe("pause", function () {
    it("blocks every write", async function () {
      const { credDefs, roles, others, governanceOrgId } = reg;
      const id = await credDef();
      await expectPauseRoles(credDefs, roles, others[5]);
      const calls = [
        () => credDefs.connect(issuerMember).registerCredDef(issuerOrg, uuidV4(), governanceOrgId, governedId, "t", VALUE, NO_REV),
        () => credDefs.connect(roles.governance).setCredDefStatus(issuerOrg, id, Status.SUSPENDED),
      ];
      for (const call of calls) await expect(call()).to.be.revertedWithCustomError(credDefs, "EnforcedPause");
      await unpause(credDefs, roles);
      await credDef();
    });
  });

  describe("upgrades and storage", function () {
    it("only UPGRADER_ROLE upgrades", async function () {
      const id = await credDef();
      await expectUpgradeOnlyByUpgrader("KanonCredDefRegistry", reg.credDefs, reg.roles, reg.others[5]);
      expect(await reg.credDefs.exists(issuerOrg, id)).to.equal(true);
    });

    it("uses the ERC-7201 slot", async function () {
      const slot = erc7201Slot("kanon.v2.KanonCredDefRegistry");
      expect(slot).to.equal("0x3638bcc4a17fd8aec133073e9f3f46504cf2a5ba41cbebc3380f1c6248cab700");
      expect(await storageAt(reg.credDefs, slot)).to.equal(addressWord(await reg.orgs.getAddress()));
      expect(await storageAt(reg.credDefs, slotOffset(slot, 1))).to.equal(addressWord(await reg.schemas.getAddress()));
      expect(await storageAt(reg.credDefs, slotOffset(slot, 3))).to.equal(addressWord(await reg.dids.getAddress()));
    });
  });
});
