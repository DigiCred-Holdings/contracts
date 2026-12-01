import { expect } from "chai";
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
  registerOrg,
  skipUnderCoverage,
  storageAt,
  unpause,
  uuidV4,
} from "./helpers";

const ATTRS = ["first_name", "last_name", "gpa"];

describe("KanonSchemaRegistry", function () {
  let reg: Registries;
  let ownerAdmin: HardhatEthersSigner;
  let ownerMember: HardhatEthersSigner;
  let granteeAdmin: HardhatEthersSigner;
  let ownerOrg: string;
  let granteeOrg: string;

  async function setup(): Promise<Registries> {
    return deployRegistries();
  }

  beforeEach(async function () {
    reg = await loadFixture(setup);
    [ownerAdmin, ownerMember, granteeAdmin] = reg.others;
    ownerOrg = await registerOrg(reg, ownerAdmin);
    granteeOrg = await registerOrg(reg, granteeAdmin);
    await addMember(reg, ownerAdmin, ownerOrg, ownerMember);
  });

  async function governedSchema(): Promise<string> {
    const id = uuidV4();
    await reg.schemas.connect(reg.roles.governance).registerGovernedSchema(id, "Transcript", "1.0", ATTRS);
    return id;
  }

  async function orgSchema(): Promise<string> {
    const id = uuidV4();
    await reg.schemas.connect(ownerMember).registerOrgSchema(ownerOrg, id, "Badge", "1.0", ATTRS);
    return id;
  }

  describe("registerGovernedSchema", function () {
    it("registers under the governance org", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const id = uuidV4();
      await expect(schemas.connect(roles.governance).registerGovernedSchema(id, "Transcript", "1.0", ATTRS))
        .to.emit(schemas, "SchemaRegistered")
        .withArgs(governanceOrgId, id, SchemaKind.GOVERNED, "Transcript", "1.0");
      const s = await schemas.getSchema(governanceOrgId, id);
      expect(s.ownerOrgId).to.equal(governanceOrgId);
      expect(s.kind).to.equal(SchemaKind.GOVERNED);
      expect(s.status).to.equal(Status.APPROVED);
      expect(s.attrNames).to.deep.equal(ATTRS);
      expect(s.createdAt).to.equal(s.changedAt);
      expect(await schemas.exists(governanceOrgId, id)).to.equal(true);
    });

    it("is GOVERNANCE_ROLE only", async function () {
      const { schemas, roles } = reg;
      for (const caller of [ownerAdmin, roles.admin]) {
        await expect(
          schemas.connect(caller).registerGovernedSchema(uuidV4(), "x", "1", ATTRS),
        ).to.be.revertedWithCustomError(schemas, "AccessControlUnauthorizedAccount");
      }
    });

    it("rejects a bad or duplicate id", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const gov = schemas.connect(roles.governance);
      await expect(gov.registerGovernedSchema("0x" + "00".repeat(16), "x", "1", ATTRS)).to.be.revertedWithCustomError(
        schemas,
        "InvalidUuid",
      );
      const id = await governedSchema();
      await expect(gov.registerGovernedSchema(id, "x", "1", ATTRS))
        .to.be.revertedWithCustomError(schemas, "SchemaExists")
        .withArgs(governanceOrgId, id);
    });
  });

  describe("registerOrgSchema", function () {
    it("lets a member register an ORG_OWNED schema", async function () {
      const { schemas } = reg;
      const id = uuidV4();
      await expect(schemas.connect(ownerMember).registerOrgSchema(ownerOrg, id, "Badge", "1.0", ATTRS))
        .to.emit(schemas, "SchemaRegistered")
        .withArgs(ownerOrg, id, SchemaKind.ORG_OWNED, "Badge", "1.0");
      const s = await schemas.getSchema(ownerOrg, id);
      expect(s.kind).to.equal(SchemaKind.ORG_OWNED);
      expect(s.status).to.equal(Status.APPROVED);
    });

    it("keys records by owner so the same id works for two orgs", async function () {
      const { schemas } = reg;
      const id = uuidV4();
      await schemas.connect(ownerMember).registerOrgSchema(ownerOrg, id, "Badge", "1.0", ATTRS);
      await schemas.connect(granteeAdmin).registerOrgSchema(granteeOrg, id, "Other", "2.0", ATTRS);
      expect((await schemas.getSchema(granteeOrg, id)).name).to.equal("Other");
      await expect(schemas.connect(ownerMember).registerOrgSchema(ownerOrg, id, "Badge", "1.0", ATTRS))
        .to.be.revertedWithCustomError(schemas, "SchemaExists")
        .withArgs(ownerOrg, id);
    });

    it("needs a member of an APPROVED org with canCreateOwnSchemas", async function () {
      const { schemas, orgs, roles, others } = reg;
      await expect(schemas.connect(granteeAdmin).registerOrgSchema(ownerOrg, uuidV4(), "x", "1", ATTRS))
        .to.be.revertedWithCustomError(schemas, "NotOrgMember")
        .withArgs(ownerOrg, granteeAdmin.address);
      await orgs.connect(roles.governance).setOrgStatus(ownerOrg, Status.SUSPENDED);
      await expect(schemas.connect(ownerMember).registerOrgSchema(ownerOrg, uuidV4(), "x", "1", ATTRS))
        .to.be.revertedWithCustomError(schemas, "OrgNotApproved")
        .withArgs(ownerOrg);
      const noCap = await registerOrg(reg, others[5], { ...ALL_CAPS, canCreateOwnSchemas: false });
      await expect(schemas.connect(others[5]).registerOrgSchema(noCap, uuidV4(), "x", "1", ATTRS))
        .to.be.revertedWithCustomError(schemas, "MissingCapability")
        .withArgs(noCap);
      await expect(schemas.connect(granteeAdmin).registerOrgSchema(granteeOrg, "0x" + "ff".repeat(16), "x", "1", ATTRS))
        .to.be.revertedWithCustomError(schemas, "InvalidUuid");
    });
    it("refuses ORG_OWNED schemas under the governance org, so a member can't squat a governed id", async function () {
      const { schemas, orgs, roles, governanceOrgId, others } = reg;
      const member = others[6];
      await orgs.connect(roles.governance).addMember(governanceOrgId, member.address);
      await orgs.connect(member).acceptMembership(governanceOrgId);
      const planned = uuidV4();
      for (const caller of [member, roles.governance]) {
        await expect(schemas.connect(caller).registerOrgSchema(governanceOrgId, planned, "State Diploma", "1.0", ATTRS))
          .to.be.revertedWithCustomError(schemas, "GovernanceOrgUsesGovernedSchemas")
          .withArgs(governanceOrgId);
      }
      expect(await schemas.exists(governanceOrgId, planned)).to.equal(false);
      await schemas.connect(roles.governance).registerGovernedSchema(planned, "State Diploma", "1.0", ATTRS);
      expect((await schemas.getSchema(governanceOrgId, planned)).kind).to.equal(SchemaKind.GOVERNED);
    });
  });

  describe("field validation", function () {
    async function expectInvalid(name: string, version: string, attrs: string[], error: string): Promise<void> {
      await expect(
        reg.schemas.connect(reg.roles.governance).registerGovernedSchema(uuidV4(), name, version, attrs),
      ).to.be.revertedWithCustomError(reg.schemas, error);
    }

    it("name and version are 1..256 bytes", async function () {
      await expectInvalid("", "1", ATTRS, "InvalidName");
      await expectInvalid("n".repeat(257), "1", ATTRS, "InvalidName");
      await expectInvalid("n", "", ATTRS, "InvalidVersion");
      await expectInvalid("n", "v".repeat(257), ATTRS, "InvalidVersion");
      await reg.schemas.connect(reg.roles.governance).registerGovernedSchema(uuidV4(), "n".repeat(256), "v".repeat(256), ATTRS);
    });

    it("attributes: 1..125 entries of 1..256 bytes, no duplicates", async function () {
      await expectInvalid("n", "1", [], "InvalidAttributes");
      await expectInvalid("n", "1", Array.from({ length: 126 }, (_, i) => `a${i}`), "InvalidAttributes");
      await expectInvalid("n", "1", ["a", ""], "InvalidAttributes");
      await expectInvalid("n", "1", ["a", "b".repeat(257)], "InvalidAttributes");
      await expect(
        reg.schemas.connect(reg.roles.governance).registerGovernedSchema(uuidV4(), "n", "1", ["a", "b", "a"]),
      )
        .to.be.revertedWithCustomError(reg.schemas, "DuplicateAttribute")
        .withArgs("a");
      const gov = reg.schemas.connect(reg.roles.governance);
      await gov.registerGovernedSchema(uuidV4(), "n", "1", Array.from({ length: 125 }, (_, i) => `a${i}`));
      await gov.registerGovernedSchema(uuidV4(), "n", "1", ["a".repeat(256), "b".repeat(256)]);
    });

    it("accepts 125 attributes of 256 bytes within the gas budget", async function () {
      skipUnderCoverage(this);
      const gov = reg.schemas.connect(reg.roles.governance);
      const attrs = Array.from({ length: 125 }, (_, i) => String(i).padStart(3, "0") + "a".repeat(253));
      const id = uuidV4();
      const tx = await gov.registerGovernedSchema(id, "n".repeat(256), "v".repeat(256), attrs, { gasLimit: 100_000_000n });
      expect((await tx.wait())!.gasUsed).to.be.lessThan(80_000_000n);
      expect((await reg.schemas.getSchema(reg.governanceOrgId, id)).attrNames).to.deep.equal(attrs);
    });

    it("rejects attributes that AnonCreds treats as the same name", async function () {
      for (const [attrs, dup] of [
        [["Name", "name"], "name"],
        [["firstname", "First Name"], "First Name"],
        [["name", "name "], "name "],
        [["NAME", "n a m e"], "n a m e"],
      ] as [string[], string][]) {
        await expect(reg.schemas.connect(reg.roles.governance).registerGovernedSchema(uuidV4(), "n", "1", attrs))
          .to.be.revertedWithCustomError(reg.schemas, "DuplicateAttribute")
          .withArgs(dup);
      }
      await reg.schemas.connect(reg.roles.governance).registerGovernedSchema(uuidV4(), "n", "1", ["first_name", "firstname_"]);
    });

    it("attribute names are printable ASCII, so on-chain dedupe matches AnonCreds and KNR-2 slots", async function () {
      for (const attrs of [["École", "école"], ["Ω"], ["\u212Aelvin"], ["a\tb"], ["a\nb"], ["a\rb"], ["x\u007f"], ["\u0000"]]) {
        await expect(
          reg.schemas.connect(reg.roles.governance).registerGovernedSchema(uuidV4(), "n", "1", attrs),
        ).to.be.revertedWithCustomError(reg.schemas, "InvalidAttributes");
        await expect(
          reg.schemas.connect(ownerMember).registerOrgSchema(ownerOrg, uuidV4(), "n", "1", attrs),
        ).to.be.revertedWithCustomError(reg.schemas, "InvalidAttributes");
      }
      await reg.schemas
        .connect(reg.roles.governance)
        .registerGovernedSchema(uuidV4(), "n", "1", ["first_name", "last name", "firstname_", " !~"]);
    });
  });

  describe("setSchemaStatus", function () {
    it("governance can make any valid transition", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const id = await governedSchema();
      const gov = schemas.connect(roles.governance);
      await expect(gov.setSchemaStatus(governanceOrgId, id, Status.SUSPENDED))
        .to.emit(schemas, "SchemaStatusChanged")
        .withArgs(governanceOrgId, id, Status.APPROVED, Status.SUSPENDED);
      await gov.setSchemaStatus(governanceOrgId, id, Status.APPROVED);
      const org = await orgSchema();
      await gov.setSchemaStatus(ownerOrg, org, Status.REVOKED);
      await expect(gov.setSchemaStatus(ownerOrg, org, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.REVOKED, Status.APPROVED);
      await expect(gov.setSchemaStatus(governanceOrgId, id, Status.PENDING))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.APPROVED, Status.PENDING);
    });

    it("the owner admin may only archive its ORG_OWNED schema", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const id = await orgSchema();
      await expect(schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.SUSPENDED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized")
        .withArgs(ownerAdmin.address);
      await expect(schemas.connect(ownerMember).setSchemaStatus(ownerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized")
        .withArgs(ownerMember.address);
      await expect(schemas.connect(granteeAdmin).setSchemaStatus(ownerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized");
      await expect(schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.ARCHIVED))
        .to.emit(schemas, "SchemaStatusChanged")
        .withArgs(ownerOrg, id, Status.APPROVED, Status.ARCHIVED);

      const governed = await governedSchema();
      await expect(schemas.connect(ownerAdmin).setSchemaStatus(governanceOrgId, governed, Status.ARCHIVED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized");
      await expect(schemas.connect(roles.admin).setSchemaStatus(governanceOrgId, governed, Status.ARCHIVED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized");
    });

    it("the owner admin can't archive a schema governance suspended", async function () {
      const { schemas, roles } = reg;
      const id = await orgSchema();
      const gov = schemas.connect(roles.governance);
      await gov.setSchemaStatus(ownerOrg, id, Status.SUSPENDED);
      await expect(schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.ARCHIVED);
      expect((await schemas.getSchema(ownerOrg, id)).status).to.equal(Status.SUSPENDED);
      await gov.setSchemaStatus(ownerOrg, id, Status.APPROVED);
      await gov.setSchemaStatus(ownerOrg, id, Status.SUSPENDED);
      await expect(gov.setSchemaStatus(ownerOrg, id, Status.ARCHIVED))
        .to.emit(schemas, "SchemaStatusChanged")
        .withArgs(ownerOrg, id, Status.SUSPENDED, Status.ARCHIVED);
      await gov.setSchemaStatus(ownerOrg, id, Status.REVOKED);
    });

    it("governance can still revoke a schema its owner archived", async function () {
      const { schemas, roles } = reg;
      const id = await orgSchema();
      await schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.ARCHIVED);
      await expect(schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.REVOKED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized")
        .withArgs(ownerAdmin.address);
      await expect(schemas.connect(roles.governance).setSchemaStatus(ownerOrg, id, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.ARCHIVED, Status.APPROVED);
      await expect(schemas.connect(roles.governance).setSchemaStatus(ownerOrg, id, Status.REVOKED))
        .to.emit(schemas, "SchemaStatusChanged")
        .withArgs(ownerOrg, id, Status.ARCHIVED, Status.REVOKED);
    });

    it("AUTH-006: governance suspends a schema its owner archived, and lifts it back to ARCHIVED only", async function () {
      const { schemas, roles } = reg;
      const id = await orgSchema();
      const gov = schemas.connect(roles.governance);
      await schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.ARCHIVED);
      await expect(schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.SUSPENDED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized")
        .withArgs(ownerAdmin.address);
      await expect(gov.setSchemaStatus(ownerOrg, id, Status.SUSPENDED))
        .to.emit(schemas, "SchemaStatusChanged")
        .withArgs(ownerOrg, id, Status.ARCHIVED, Status.SUSPENDED);
      await expect(schemas.connect(ownerAdmin).setSchemaStatus(ownerOrg, id, Status.ARCHIVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.ARCHIVED);
      await expect(gov.setSchemaStatus(ownerOrg, id, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.APPROVED);
      await expect(gov.setSchemaStatus(ownerOrg, id, Status.ARCHIVED))
        .to.emit(schemas, "SchemaStatusChanged")
        .withArgs(ownerOrg, id, Status.SUSPENDED, Status.ARCHIVED);

      const lifted = await orgSchema();
      await gov.setSchemaStatus(ownerOrg, lifted, Status.SUSPENDED);
      await expect(gov.setSchemaStatus(ownerOrg, lifted, Status.APPROVED))
        .to.emit(schemas, "SchemaStatusChanged")
        .withArgs(ownerOrg, lifted, Status.SUSPENDED, Status.APPROVED);
    });

    it("needs an existing schema", async function () {
      const missing = uuidV4();
      await expect(reg.schemas.connect(reg.roles.governance).setSchemaStatus(ownerOrg, missing, Status.ARCHIVED))
        .to.be.revertedWithCustomError(reg.schemas, "SchemaNotFound")
        .withArgs(ownerOrg, missing);
    });
  });

  describe("grants", function () {
    it("governance grants a governed schema", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const id = await governedSchema();
      await expect(schemas.connect(roles.governance).setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(governanceOrgId, id, granteeOrg, Status.NONE, Status.APPROVED, roles.governance.address);
      const g = await schemas.getGrant(governanceOrgId, id, granteeOrg);
      expect(g.status).to.equal(Status.APPROVED);
      expect(g.grantedBy).to.equal(roles.governance.address);
      expect(g.grantedAt).to.be.greaterThan(0n);
      expect(g.changedAt).to.equal(g.grantedAt);
      expect(await schemas.grantStatusOf(governanceOrgId, id, granteeOrg)).to.equal(Status.APPROVED);
    });

    it("only governance grants a governed schema", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const id = await governedSchema();
      for (const caller of [ownerAdmin, roles.admin]) {
        await expect(schemas.connect(caller).setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED))
          .to.be.revertedWithCustomError(schemas, "NotAuthorized")
          .withArgs(caller.address);
      }
    });

    it("only the owner admin grants an ORG_OWNED schema, governance can revoke (SCH-011)", async function () {
      const { schemas, roles, others } = reg;
      const id = await orgSchema();
      for (const caller of [ownerMember, granteeAdmin, roles.governance]) {
        await expect(schemas.connect(caller).setGrant(ownerOrg, id, granteeOrg, Status.APPROVED))
          .to.be.revertedWithCustomError(schemas, "NotAuthorized")
          .withArgs(caller.address);
      }
      await expect(schemas.connect(ownerAdmin).setGrant(ownerOrg, id, granteeOrg, Status.APPROVED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(ownerOrg, id, granteeOrg, Status.NONE, Status.APPROVED, ownerAdmin.address);
      await expect(schemas.connect(roles.governance).setGrant(ownerOrg, id, granteeOrg, Status.REVOKED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(ownerOrg, id, granteeOrg, Status.APPROVED, Status.REVOKED, roles.governance.address);
      const third = await registerOrg(reg, others[5]);
      await schemas.connect(ownerAdmin).setGrant(ownerOrg, id, third, Status.APPROVED);
      await schemas.connect(ownerAdmin).setGrant(ownerOrg, id, third, Status.SUSPENDED);
      await expect(schemas.connect(roles.governance).setGrant(ownerOrg, id, third, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized")
        .withArgs(roles.governance.address);
    });

    it("the owner admin can't grant while the owner org is not APPROVED, governance can still suspend and revoke", async function () {
      const { schemas, orgs, roles, others } = reg;
      const id = await orgSchema();
      await schemas.connect(ownerAdmin).setGrant(ownerOrg, id, granteeOrg, Status.APPROVED);
      const third = await registerOrg(reg, others[5]);
      for (const status of [Status.SUSPENDED, Status.REVOKED]) {
        await orgs.connect(roles.governance).setOrgStatus(ownerOrg, status);
        await expect(schemas.connect(ownerAdmin).setGrant(ownerOrg, id, third, Status.APPROVED))
          .to.be.revertedWithCustomError(schemas, "OrgNotApproved")
          .withArgs(ownerOrg);
        await expect(schemas.connect(ownerAdmin).setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED))
          .to.be.revertedWithCustomError(schemas, "OrgNotApproved")
          .withArgs(ownerOrg);
      }
      await expect(schemas.connect(roles.governance).setGrant(ownerOrg, id, third, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "NotAuthorized")
        .withArgs(roles.governance.address);
      await schemas.connect(roles.governance).setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      await schemas.connect(roles.governance).setGrant(ownerOrg, id, granteeOrg, Status.REVOKED);
    });

    it("checks the schema, grantee and target status", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const gov = schemas.connect(roles.governance);
      const missing = uuidV4();
      await expect(gov.setGrant(governanceOrgId, missing, granteeOrg, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "SchemaNotFound")
        .withArgs(governanceOrgId, missing);
      const id = await governedSchema();
      const unknown = uuidV4();
      await expect(gov.setGrant(governanceOrgId, id, unknown, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "GranteeNotFound")
        .withArgs(unknown);
      await expect(gov.setGrant(governanceOrgId, id, governanceOrgId, Status.APPROVED)).to.be.revertedWithCustomError(
        schemas,
        "SelfGrant",
      );
      const own = await orgSchema();
      await expect(schemas.connect(ownerAdmin).setGrant(ownerOrg, own, ownerOrg, Status.APPROVED)).to.be.revertedWithCustomError(
        schemas,
        "SelfGrant",
      );
      for (const to of [Status.NONE, Status.PENDING, Status.ARCHIVED]) {
        await expect(gov.setGrant(governanceOrgId, id, granteeOrg, to))
          .to.be.revertedWithCustomError(schemas, "InvalidGrantStatus")
          .withArgs(to);
      }
    });

    it("a new grant must be APPROVED on an APPROVED schema", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const gov = schemas.connect(roles.governance);
      const id = await governedSchema();
      for (const to of [Status.SUSPENDED, Status.REVOKED]) {
        await expect(gov.setGrant(governanceOrgId, id, granteeOrg, to))
          .to.be.revertedWithCustomError(schemas, "InvalidTransition")
          .withArgs(Status.NONE, to);
      }
      await gov.setSchemaStatus(governanceOrgId, id, Status.SUSPENDED);
      await expect(gov.setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "SchemaNotApproved")
        .withArgs(governanceOrgId, id);
    });

    it("existing grants go APPROVED <-> SUSPENDED and REVOKED is final", async function () {
      const { schemas, roles, governanceOrgId } = reg;
      const gov = schemas.connect(roles.governance);
      const id = await governedSchema();
      await gov.setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED);
      const created = await schemas.getGrant(governanceOrgId, id, granteeOrg);
      await expect(gov.setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.APPROVED, Status.APPROVED);
      await gov.setGrant(governanceOrgId, id, granteeOrg, Status.SUSPENDED);
      expect(await schemas.grantStatusOf(governanceOrgId, id, granteeOrg)).to.equal(Status.SUSPENDED);
      await gov.setSchemaStatus(governanceOrgId, id, Status.SUSPENDED);
      await gov.setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED);
      await gov.setGrant(governanceOrgId, id, granteeOrg, Status.REVOKED);
      const revoked = await schemas.getGrant(governanceOrgId, id, granteeOrg);
      expect(revoked.grantedAt).to.equal(created.grantedAt);
      expect(revoked.changedAt).to.be.greaterThan(created.changedAt);
      for (const to of [Status.APPROVED, Status.SUSPENDED, Status.REVOKED]) {
        await expect(gov.setGrant(governanceOrgId, id, granteeOrg, to))
          .to.be.revertedWithCustomError(schemas, "InvalidTransition")
          .withArgs(Status.REVOKED, to);
      }
    });

    it("the owner admin can't lift a grant suspension governance put in place", async function () {
      const { schemas, roles } = reg;
      const id = await orgSchema();
      const owner = schemas.connect(ownerAdmin);
      const gov = schemas.connect(roles.governance);
      await owner.setGrant(ownerOrg, id, granteeOrg, Status.APPROVED);
      await gov.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      await expect(owner.setGrant(ownerOrg, id, granteeOrg, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.APPROVED);
      expect(await schemas.grantStatusOf(ownerOrg, id, granteeOrg)).to.equal(Status.SUSPENDED);

      await expect(gov.setGrant(ownerOrg, id, granteeOrg, Status.APPROVED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(ownerOrg, id, granteeOrg, Status.SUSPENDED, Status.APPROVED, roles.governance.address);
      await owner.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      await expect(owner.setGrant(ownerOrg, id, granteeOrg, Status.APPROVED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(ownerOrg, id, granteeOrg, Status.SUSPENDED, Status.APPROVED, ownerAdmin.address);

      await gov.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      await expect(owner.setGrant(ownerOrg, id, granteeOrg, Status.REVOKED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(ownerOrg, id, granteeOrg, Status.SUSPENDED, Status.REVOKED, ownerAdmin.address);
    });

    it("governance takes over a grant suspension the owner placed, so the owner can no longer lift it", async function () {
      const { schemas, roles } = reg;
      const id = await orgSchema();
      const owner = schemas.connect(ownerAdmin);
      const gov = schemas.connect(roles.governance);
      await owner.setGrant(ownerOrg, id, granteeOrg, Status.APPROVED);
      await owner.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      await expect(owner.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.SUSPENDED);

      await expect(gov.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(ownerOrg, id, granteeOrg, Status.SUSPENDED, Status.SUSPENDED, roles.governance.address);
      await expect(gov.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.SUSPENDED);
      await expect(owner.setGrant(ownerOrg, id, granteeOrg, Status.APPROVED))
        .to.be.revertedWithCustomError(schemas, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.APPROVED);
      expect(await schemas.grantStatusOf(ownerOrg, id, granteeOrg)).to.equal(Status.SUSPENDED);

      await gov.setGrant(ownerOrg, id, granteeOrg, Status.APPROVED);
      await owner.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      await gov.setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      await expect(owner.setGrant(ownerOrg, id, granteeOrg, Status.REVOKED))
        .to.emit(schemas, "GrantChanged")
        .withArgs(ownerOrg, id, granteeOrg, Status.SUSPENDED, Status.REVOKED, ownerAdmin.address);
    });

    it("grantedBy follows the latest change", async function () {
      const { schemas, roles } = reg;
      const id = await orgSchema();
      await schemas.connect(ownerAdmin).setGrant(ownerOrg, id, granteeOrg, Status.APPROVED);
      await schemas.connect(roles.governance).setGrant(ownerOrg, id, granteeOrg, Status.SUSPENDED);
      expect((await schemas.getGrant(ownerOrg, id, granteeOrg)).grantedBy).to.equal(roles.governance.address);
    });

    it("grantStatusOf is APPROVED for the owner of an ORG_OWNED schema only", async function () {
      const { schemas, governanceOrgId } = reg;
      const own = await orgSchema();
      expect(await schemas.grantStatusOf(ownerOrg, own, ownerOrg)).to.equal(Status.APPROVED);
      expect(await schemas.grantStatusOf(ownerOrg, own, granteeOrg)).to.equal(Status.NONE);
      const governed = await governedSchema();
      expect(await schemas.grantStatusOf(governanceOrgId, governed, governanceOrgId)).to.equal(Status.NONE);
      expect(await schemas.grantStatusOf(ownerOrg, uuidV4(), ownerOrg)).to.equal(Status.NONE);
      const missing = uuidV4();
      await expect(schemas.getSchema(ownerOrg, missing))
        .to.be.revertedWithCustomError(schemas, "SchemaNotFound")
        .withArgs(ownerOrg, missing);
    });
  });

  describe("pause", function () {
    it("blocks every write", async function () {
      const { schemas, roles, others, governanceOrgId } = reg;
      const id = await governedSchema();
      await expectPauseRoles(schemas, roles, others[5]);
      const gov = schemas.connect(roles.governance);
      const calls = [
        () => gov.registerGovernedSchema(uuidV4(), "x", "1", ATTRS),
        () => schemas.connect(ownerMember).registerOrgSchema(ownerOrg, uuidV4(), "x", "1", ATTRS),
        () => gov.setSchemaStatus(governanceOrgId, id, Status.SUSPENDED),
        () => gov.setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED),
      ];
      for (const call of calls) await expect(call()).to.be.revertedWithCustomError(schemas, "EnforcedPause");
      await unpause(schemas, roles);
      await gov.setGrant(governanceOrgId, id, granteeOrg, Status.APPROVED);
    });
  });

  describe("upgrades and storage", function () {
    it("only UPGRADER_ROLE upgrades", async function () {
      const id = await governedSchema();
      await expectUpgradeOnlyByUpgrader("KanonSchemaRegistry", reg.schemas, reg.roles, reg.others[5]);
      expect(await reg.schemas.exists(reg.governanceOrgId, id)).to.equal(true);
    });

    it("uses the ERC-7201 slot", async function () {
      const slot = erc7201Slot("kanon.v2.KanonSchemaRegistry");
      expect(slot).to.equal("0xbc763e6bce16bac952a8fe33ad2d5e5d11133d6cd74b5b0b55b35b00bf13d200");
      expect(await storageAt(reg.schemas, slot)).to.equal(addressWord(await reg.orgs.getAddress()));
    });
  });
});
