import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";

import {
  ALL_CAPS,
  NO_CAPS,
  Registries,
  Status,
  addMember,
  addressWord,
  deployRegistries,
  erc7201Slot,
  expectPauseRoles,
  expectUpgradeOnlyByUpgrader,
  registerOrg,
  rolesArg,
  slotOffset,
  storageAt,
  unpause,
  uuidV4,
} from "./helpers";

const ALL_STATUSES = [Status.NONE, Status.PENDING, Status.APPROVED, Status.SUSPENDED, Status.REVOKED, Status.ARCHIVED];
const ALLOWED: Record<number, number[]> = {
  [Status.PENDING]: [Status.APPROVED],
  [Status.APPROVED]: [Status.SUSPENDED, Status.REVOKED, Status.ARCHIVED],
  [Status.SUSPENDED]: [Status.APPROVED, Status.REVOKED, Status.ARCHIVED],
  [Status.REVOKED]: [],
  [Status.ARCHIVED]: [Status.REVOKED],
};

describe("KanonOrgRegistry", function () {
  let reg: Registries;

  beforeEach(async function () {
    reg = await loadFixture(deployRegistries);
  });

  describe("initialize", function () {
    it("creates the governance org owned by the VDR timelock", async function () {
      const { orgs, roles, governanceOrgId } = reg;
      expect(await orgs.governanceOrgId()).to.equal(governanceOrgId);
      const org = await orgs.getOrg(governanceOrgId);
      expect(org.admin).to.equal(roles.governance.address);
      expect(org.status).to.equal(Status.APPROVED);
      expect(org.caps.canRegisterDid).to.equal(true);
      expect(org.caps.canCreateOwnSchemas).to.equal(true);
      expect(org.caps.canIssue).to.equal(true);
      expect(org.name).to.equal("Kanon Test VDR");
      expect(await orgs.orgOf(roles.governance.address)).to.equal(governanceOrgId);
      expect(await orgs.isAdmin(governanceOrgId, roles.governance.address)).to.equal(true);
      expect(await orgs.version()).to.equal("2.0.0");
    });

    it("grants every role to its own holder", async function () {
      const { orgs, roles } = reg;
      expect(await orgs.hasRole(await orgs.DEFAULT_ADMIN_ROLE(), roles.admin.address)).to.equal(true);
      expect(await orgs.hasRole(await orgs.UPGRADER_ROLE(), roles.upgrader.address)).to.equal(true);
      expect(await orgs.hasRole(await orgs.CONFIG_ROLE(), roles.config.address)).to.equal(true);
      expect(await orgs.hasRole(await orgs.GOVERNANCE_ROLE(), roles.governance.address)).to.equal(true);
      expect(await orgs.hasRole(await orgs.PAUSER_ROLE(), roles.pauser.address)).to.equal(true);
      expect(await orgs.hasRole(await orgs.GOVERNANCE_ROLE(), roles.admin.address)).to.equal(false);
    });

    it("can't be initialized twice", async function () {
      const { orgs, roles } = reg;
      await expect(orgs.initialize(rolesArg(roles), uuidV4(), "again")).to.be.revertedWithCustomError(
        orgs,
        "InvalidInitialization",
      );
    });

    it("locks the implementation", async function () {
      const impl = await ethers.getContractAt(
        "KanonOrgRegistry",
        await upgrades.erc1967.getImplementationAddress(await reg.orgs.getAddress()),
      );
      await expect(impl.initialize(rolesArg(reg.roles), uuidV4(), "x")).to.be.revertedWithCustomError(
        impl,
        "InvalidInitialization",
      );
    });

    it("rejects a zero role holder and a bad governance org id", async function () {
      const factory = await ethers.getContractFactory("KanonOrgRegistry");
      const r = rolesArg(reg.roles);
      await expect(
        upgrades.deployProxy(factory, [{ ...r, pauser: ethers.ZeroAddress }, uuidV4(), "x"], { kind: "uups" }),
      ).to.be.revertedWithCustomError(factory, "ZeroRoleHolder");
      await expect(
        upgrades.deployProxy(factory, [r, "0x" + "11".repeat(16), "x"], { kind: "uups" }),
      ).to.be.revertedWithCustomError(factory, "InvalidUuid");
    });
  });

  describe("registerOrg", function () {
    it("registers an org and its admin", async function () {
      const { orgs, roles, others } = reg;
      const orgId = uuidV4();
      await expect(orgs.connect(roles.governance).registerOrg(orgId, others[0].address, "School", ALL_CAPS, Status.PENDING))
        .to.emit(orgs, "OrgRegistered")
        .withArgs(orgId, others[0].address, "School", Status.PENDING, [true, true, true]);
      expect(await orgs.exists(orgId)).to.equal(true);
      expect(await orgs.statusOf(orgId)).to.equal(Status.PENDING);
      expect(await orgs.orgOf(others[0].address)).to.equal(orgId);
      expect(await orgs.isMember(orgId, others[0].address)).to.equal(true);
      const org = await orgs.getOrg(orgId);
      expect(org.createdAt).to.be.greaterThan(0n);
      expect(org.changedAt).to.equal(org.createdAt);
    });

    it("is GOVERNANCE_ROLE only", async function () {
      const { orgs, roles, others } = reg;
      for (const signer of [others[0], roles.admin, roles.config]) {
        await expect(
          orgs.connect(signer).registerOrg(uuidV4(), others[1].address, "x", ALL_CAPS, Status.APPROVED),
        ).to.be.revertedWithCustomError(orgs, "AccessControlUnauthorizedAccount");
      }
    });

    it("only accepts PENDING or APPROVED as the initial status", async function () {
      const { orgs, roles, others } = reg;
      for (const status of [Status.NONE, Status.SUSPENDED, Status.REVOKED, Status.ARCHIVED]) {
        await expect(orgs.connect(roles.governance).registerOrg(uuidV4(), others[0].address, "x", ALL_CAPS, status))
          .to.be.revertedWithCustomError(orgs, "InvalidInitialStatus")
          .withArgs(status);
      }
    });

    it("rejects ids that are not uuid v4", async function () {
      const { orgs, roles, others } = reg;
      const v1 = "0x" + "11".repeat(6) + "11" + "11" + "91" + "11".repeat(7);
      const badVariant = "0x" + "11".repeat(6) + "41" + "11" + "c1" + "11".repeat(7);
      for (const id of [ethers.ZeroHash.slice(0, 34), v1, badVariant]) {
        await expect(orgs.connect(roles.governance).registerOrg(id, others[0].address, "x", ALL_CAPS, Status.APPROVED))
          .to.be.revertedWithCustomError(orgs, "InvalidUuid")
          .withArgs(id);
      }
    });

    it("rejects a duplicate id, a zero admin and an admin already in an org", async function () {
      const { orgs, roles, others } = reg;
      const gov = orgs.connect(roles.governance);
      const orgId = await registerOrg(reg, others[0]);
      await expect(gov.registerOrg(orgId, others[1].address, "x", ALL_CAPS, Status.APPROVED))
        .to.be.revertedWithCustomError(orgs, "OrgExists")
        .withArgs(orgId);
      await expect(gov.registerOrg(uuidV4(), ethers.ZeroAddress, "x", ALL_CAPS, Status.APPROVED)).to.be.revertedWithCustomError(
        orgs,
        "ZeroAdmin",
      );
      await expect(gov.registerOrg(uuidV4(), others[0].address, "x", ALL_CAPS, Status.APPROVED))
        .to.be.revertedWithCustomError(orgs, "AdminIsMemberOfAnotherOrg")
        .withArgs(others[0].address);
      await addMember(reg, others[0], orgId, others[1]);
      await expect(gov.registerOrg(uuidV4(), others[1].address, "x", ALL_CAPS, Status.APPROVED))
        .to.be.revertedWithCustomError(orgs, "AdminIsMemberOfAnotherOrg")
        .withArgs(others[1].address);
    });

    it("checks the name length", async function () {
      const { orgs, roles, others } = reg;
      const gov = orgs.connect(roles.governance);
      await expect(gov.registerOrg(uuidV4(), others[0].address, "", ALL_CAPS, Status.APPROVED)).to.be.revertedWithCustomError(
        orgs,
        "InvalidName",
      );
      await expect(
        gov.registerOrg(uuidV4(), others[0].address, "a".repeat(129), ALL_CAPS, Status.APPROVED),
      ).to.be.revertedWithCustomError(orgs, "InvalidName");
      await gov.registerOrg(uuidV4(), others[0].address, "a".repeat(128), ALL_CAPS, Status.APPROVED);
    });
  });

  describe("setOrgStatus", function () {
    async function orgIn(status: number): Promise<string> {
      const gov = reg.orgs.connect(reg.roles.governance);
      const admin = ethers.Wallet.createRandom();
      if (status === Status.PENDING) return registerOrg(reg, admin, ALL_CAPS, Status.PENDING);
      const orgId = await registerOrg(reg, admin);
      if (status !== Status.APPROVED) await gov.setOrgStatus(orgId, status);
      return orgId;
    }

    it("follows the transition table", async function () {
      const { orgs, roles } = reg;
      const gov = orgs.connect(roles.governance);
      for (const from of [Status.PENDING, Status.APPROVED, Status.SUSPENDED, Status.REVOKED, Status.ARCHIVED]) {
        for (const to of ALL_STATUSES) {
          const orgId = await orgIn(from);
          if (ALLOWED[from].includes(to)) {
            await expect(gov.setOrgStatus(orgId, to)).to.emit(orgs, "OrgStatusChanged").withArgs(orgId, from, to);
            expect(await orgs.statusOf(orgId)).to.equal(to);
          } else {
            await expect(gov.setOrgStatus(orgId, to))
              .to.be.revertedWithCustomError(orgs, "InvalidTransition")
              .withArgs(from, to);
          }
        }
      }
    });

    it("never closes the governance org, which can still be SUSPENDED and APPROVED again", async function () {
      const { orgs, roles, governanceOrgId } = reg;
      const gov = orgs.connect(roles.governance);
      for (const from of [Status.APPROVED, Status.SUSPENDED]) {
        if (from === Status.SUSPENDED) await gov.setOrgStatus(governanceOrgId, Status.SUSPENDED);
        for (const to of [Status.REVOKED, Status.ARCHIVED]) {
          await expect(gov.setOrgStatus(governanceOrgId, to))
            .to.be.revertedWithCustomError(orgs, "GovernanceOrgNotClosable")
            .withArgs(governanceOrgId);
        }
      }
      await expect(gov.setOrgStatus(governanceOrgId, Status.APPROVED))
        .to.emit(orgs, "OrgStatusChanged")
        .withArgs(governanceOrgId, Status.SUSPENDED, Status.APPROVED);
      const other = await orgIn(Status.APPROVED);
      await gov.setOrgStatus(other, Status.REVOKED);
    });

    it("is GOVERNANCE_ROLE only and needs an existing org", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await expect(orgs.connect(others[0]).setOrgStatus(orgId, Status.SUSPENDED)).to.be.revertedWithCustomError(
        orgs,
        "AccessControlUnauthorizedAccount",
      );
      const missing = uuidV4();
      await expect(orgs.connect(roles.governance).setOrgStatus(missing, Status.SUSPENDED))
        .to.be.revertedWithCustomError(orgs, "OrgNotFound")
        .withArgs(missing);
    });
  });

  describe("setCapabilities", function () {
    it("updates capabilities", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0], NO_CAPS);
      const caps = { canRegisterDid: true, canCreateOwnSchemas: false, canIssue: true };
      await expect(orgs.connect(roles.governance).setCapabilities(orgId, caps))
        .to.emit(orgs, "OrgCapabilitiesChanged")
        .withArgs(orgId, [true, false, true]);
      const got = await orgs.capabilitiesOf(orgId);
      expect([got.canRegisterDid, got.canCreateOwnSchemas, got.canIssue]).to.deep.equal([true, false, true]);
    });

    it("is GOVERNANCE_ROLE only and needs an existing org", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await expect(orgs.connect(others[0]).setCapabilities(orgId, NO_CAPS)).to.be.revertedWithCustomError(
        orgs,
        "AccessControlUnauthorizedAccount",
      );
      await expect(orgs.connect(roles.governance).setCapabilities(uuidV4(), NO_CAPS)).to.be.revertedWithCustomError(
        orgs,
        "OrgNotFound",
      );
    });
  });

  describe("admin changes", function () {
    it("transferAdmin offers the org to a new account, which takes it with acceptAdmin", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await expect(orgs.connect(others[0]).transferAdmin(orgId, others[1].address))
        .to.emit(orgs, "AdminTransferStarted")
        .withArgs(orgId, others[0].address, others[1].address);
      expect(await orgs.pendingAdminOf(orgId)).to.equal(others[1].address);
      expect(await orgs.isAdmin(orgId, others[0].address)).to.equal(true);
      expect(await orgs.orgOf(others[1].address)).to.equal(ethers.ZeroHash.slice(0, 34));
      await expect(orgs.connect(others[1]).acceptAdmin(orgId))
        .to.emit(orgs, "OrgAdminChanged")
        .withArgs(orgId, others[0].address, others[1].address, false);
      expect(await orgs.pendingAdminOf(orgId)).to.equal(ethers.ZeroAddress);
      expect(await orgs.isAdmin(orgId, others[1].address)).to.equal(true);
      expect(await orgs.isAdmin(orgId, others[0].address)).to.equal(false);
      expect(await orgs.isMember(orgId, others[0].address)).to.equal(false);
      expect(await orgs.orgOf(others[0].address)).to.equal(ethers.ZeroHash.slice(0, 34));
      await registerOrg(reg, others[0]);
    });

    it("transferAdmin to a member of the same org promotes that member", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await orgs.connect(others[0]).transferAdmin(orgId, others[1].address);
      await orgs.connect(others[1]).acceptAdmin(orgId);
      expect(await orgs.isAdmin(orgId, others[1].address)).to.equal(true);
      expect(await orgs.isMember(orgId, others[1].address)).to.equal(true);
      await expect(orgs.connect(others[1]).removeMember(orgId, others[1].address))
        .to.be.revertedWithCustomError(orgs, "MemberNotFound")
        .withArgs(orgId, others[1].address);
    });

    it("transferAdmin checks the caller and the new admin", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      const otherOrg = await registerOrg(reg, others[2]);
      await addMember(reg, others[0], orgId, others[1]);
      await addMember(reg, others[2], otherOrg, others[3]);

      for (const caller of [others[1], roles.governance, others[2]]) {
        await expect(orgs.connect(caller).transferAdmin(orgId, others[4].address))
          .to.be.revertedWithCustomError(orgs, "NotOrgAdmin")
          .withArgs(orgId, caller.address);
      }
      const admin = orgs.connect(others[0]);
      await expect(admin.transferAdmin(orgId, ethers.ZeroAddress)).to.be.revertedWithCustomError(orgs, "ZeroAdmin");
      await expect(admin.transferAdmin(orgId, others[0].address)).to.be.revertedWithCustomError(orgs, "SameAdmin");
      for (const taken of [others[2], others[3]]) {
        await expect(admin.transferAdmin(orgId, taken.address))
          .to.be.revertedWithCustomError(orgs, "AdminIsMemberOfAnotherOrg")
          .withArgs(taken.address);
      }
    });

    it("transferAdmin is closed unless the org is PENDING or APPROVED", async function () {
      const { orgs, roles, others } = reg;
      for (const [i, status] of [Status.REVOKED, Status.ARCHIVED, Status.SUSPENDED].entries()) {
        const admin = others[3 + i];
        const orgId = await registerOrg(reg, admin);
        await orgs.connect(roles.governance).setOrgStatus(orgId, status);
        await expect(orgs.connect(admin).transferAdmin(orgId, ethers.Wallet.createRandom().address))
          .to.be.revertedWithCustomError(orgs, "OrgClosed")
          .withArgs(orgId);
      }
      const pending = await registerOrg(reg, others[0], ALL_CAPS, Status.PENDING);
      await orgs.connect(others[0]).transferAdmin(pending, others[1].address);
      await orgs.connect(others[1]).acceptAdmin(pending);
    });

    it("a hostile admin can't bind a free address it does not control", async function () {
      const { orgs, roles, others } = reg;
      const [attacker, accomplice, victim, rescue] = others;
      const orgX = await registerOrg(reg, attacker);
      await addMember(reg, attacker, orgX, accomplice);
      const victimOrg = await registerOrg(reg, others[5]);
      await orgs.connect(others[5]).addMember(victimOrg, victim.address);
      await orgs.connect(attacker).transferAdmin(orgX, victim.address);
      expect(await orgs.orgOf(victim.address)).to.equal(ethers.ZeroHash.slice(0, 34));
      expect(await orgs.isAdmin(orgX, victim.address)).to.equal(false);
      await orgs.connect(victim).acceptMembership(victimOrg);
      await expect(orgs.connect(victim).acceptAdmin(orgX))
        .to.be.revertedWithCustomError(orgs, "AdminIsMemberOfAnotherOrg")
        .withArgs(victim.address);
      await orgs.connect(attacker).transferAdmin(orgX, rescue.address);
      await orgs.connect(roles.governance).registerOrg(uuidV4(), rescue.address, "New Org", ALL_CAPS, Status.APPROVED);
      await expect(orgs.connect(rescue).acceptAdmin(orgX))
        .to.be.revertedWithCustomError(orgs, "AdminIsMemberOfAnotherOrg")
        .withArgs(rescue.address);
      await expect(orgs.connect(accomplice).acceptAdmin(orgX))
        .to.be.revertedWithCustomError(orgs, "NotPendingAdmin")
        .withArgs(orgX, accomplice.address);
    });

    it("the pending offer is dropped by cancel, a new offer, replaceAdmin or a status change", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      const admin = orgs.connect(others[0]);
      await expect(admin.cancelAdminTransfer(orgId)).to.be.revertedWithCustomError(orgs, "NoPendingAdmin").withArgs(orgId);
      await admin.transferAdmin(orgId, others[1].address);
      await expect(orgs.connect(others[1]).cancelAdminTransfer(orgId)).to.be.revertedWithCustomError(orgs, "NotOrgAdmin");
      await expect(admin.cancelAdminTransfer(orgId)).to.emit(orgs, "AdminTransferCancelled").withArgs(orgId, others[1].address);
      await expect(orgs.connect(others[1]).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "NotPendingAdmin");

      await admin.transferAdmin(orgId, others[1].address);
      await admin.transferAdmin(orgId, others[2].address);
      await expect(orgs.connect(others[1]).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "NotPendingAdmin");

      const gov = orgs.connect(roles.governance);
      await gov.setOrgStatus(orgId, Status.SUSPENDED);
      expect(await orgs.pendingAdminOf(orgId)).to.equal(ethers.ZeroAddress);
      await gov.setOrgStatus(orgId, Status.APPROVED);
      await expect(orgs.connect(others[2]).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "NotPendingAdmin");

      await admin.transferAdmin(orgId, others[2].address);
      await gov.replaceAdmin(orgId, others[3].address);
      await expect(orgs.connect(others[2]).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "NotPendingAdmin");
      expect(await orgs.isAdmin(orgId, others[3].address)).to.equal(true);
    });

    it("ORG-010: removing a member or an invite drops that account's admin offer", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      const admin = orgs.connect(others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await admin.transferAdmin(orgId, others[1].address);
      await expect(admin.removeMember(orgId, others[1].address))
        .to.emit(orgs, "AdminTransferCancelled")
        .withArgs(orgId, others[1].address);
      expect(await orgs.pendingAdminOf(orgId)).to.equal(ethers.ZeroAddress);
      await expect(orgs.connect(others[1]).acceptAdmin(orgId))
        .to.be.revertedWithCustomError(orgs, "NotPendingAdmin")
        .withArgs(orgId, others[1].address);
      expect(await orgs.isAdmin(orgId, others[0].address)).to.equal(true);
      expect(await orgs.isMember(orgId, others[0].address)).to.equal(true);

      await admin.addMember(orgId, others[2].address);
      await admin.transferAdmin(orgId, others[2].address);
      await expect(admin.removeMember(orgId, others[2].address))
        .to.emit(orgs, "AdminTransferCancelled")
        .withArgs(orgId, others[2].address);
      await expect(orgs.connect(others[2]).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "NotPendingAdmin");
    });

    it("ORG-010: a member who leaves loses its admin offer", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await orgs.connect(others[0]).transferAdmin(orgId, others[1].address);
      await expect(orgs.connect(others[1]).leaveOrg())
        .to.emit(orgs, "AdminTransferCancelled")
        .withArgs(orgId, others[1].address);
      expect(await orgs.pendingAdminOf(orgId)).to.equal(ethers.ZeroAddress);
      await expect(orgs.connect(others[1]).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "NotPendingAdmin");
      expect(await orgs.isAdmin(orgId, others[0].address)).to.equal(true);
      expect(await orgs.isMember(orgId, others[0].address)).to.equal(true);
    });

    it("removing or losing another member keeps an offer to someone else", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      const admin = orgs.connect(others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await addMember(reg, others[0], orgId, others[2]);
      await admin.transferAdmin(orgId, others[3].address);
      await expect(admin.removeMember(orgId, others[1].address)).to.not.emit(orgs, "AdminTransferCancelled");
      await expect(orgs.connect(others[2]).leaveOrg()).to.not.emit(orgs, "AdminTransferCancelled");
      expect(await orgs.pendingAdminOf(orgId)).to.equal(others[3].address);
      await expect(orgs.connect(others[3]).acceptAdmin(orgId)).to.emit(orgs, "OrgAdminChanged");
    });

    it("a queued governance registerOrg and replaceAdmin still execute after a hostile transferAdmin", async function () {
      const { orgs, roles, others } = reg;
      const [attacker, victim, rescue, admin2] = others;
      const orgX = await registerOrg(reg, attacker);
      await orgs.connect(attacker).transferAdmin(orgX, victim.address);
      await orgs.connect(roles.governance).registerOrg(uuidV4(), victim.address, "Victim Org", ALL_CAPS, Status.APPROVED);
      const orgY = await registerOrg(reg, admin2);
      await orgs.connect(attacker).transferAdmin(orgX, rescue.address);
      await orgs.connect(roles.governance).replaceAdmin(orgY, rescue.address);
      expect(await orgs.isAdmin(orgY, rescue.address)).to.equal(true);
    });

    it("replaceAdmin is governance recovery", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await expect(orgs.connect(others[0]).replaceAdmin(orgId, others[1].address)).to.be.revertedWithCustomError(
        orgs,
        "AccessControlUnauthorizedAccount",
      );
      await expect(orgs.connect(roles.governance).replaceAdmin(uuidV4(), others[1].address)).to.be.revertedWithCustomError(
        orgs,
        "OrgNotFound",
      );
      await expect(orgs.connect(roles.governance).replaceAdmin(orgId, others[0].address)).to.be.revertedWithCustomError(
        orgs,
        "SameAdmin",
      );
      await expect(orgs.connect(roles.governance).replaceAdmin(orgId, others[1].address))
        .to.emit(orgs, "OrgAdminChanged")
        .withArgs(orgId, others[0].address, others[1].address, true);
      expect(await orgs.orgOf(others[0].address)).to.equal(ethers.ZeroHash.slice(0, 34));
      expect(await orgs.isAdmin(orgId, others[1].address)).to.equal(true);
    });
  });

  describe("members", function () {
    it("the admin invites and the member accepts", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await expect(orgs.connect(others[0]).addMember(orgId, others[1].address))
        .to.emit(orgs, "MemberInvited")
        .withArgs(orgId, others[1].address);
      expect(await orgs.isInvited(orgId, others[1].address)).to.equal(true);
      expect(await orgs.isMember(orgId, others[1].address)).to.equal(false);
      expect(await orgs.orgOf(others[1].address)).to.equal(ethers.ZeroHash.slice(0, 34));
      await expect(orgs.connect(others[1]).acceptMembership(orgId))
        .to.emit(orgs, "MemberAdded")
        .withArgs(orgId, others[1].address);
      expect(await orgs.isInvited(orgId, others[1].address)).to.equal(false);
      expect(await orgs.isMember(orgId, others[1].address)).to.equal(true);
      expect(await orgs.isAdmin(orgId, others[1].address)).to.equal(false);
      expect(await orgs.orgOf(others[1].address)).to.equal(orgId);
      await expect(orgs.connect(others[0]).removeMember(orgId, others[1].address))
        .to.emit(orgs, "MemberRemoved")
        .withArgs(orgId, others[1].address);
      expect(await orgs.isMember(orgId, others[1].address)).to.equal(false);
    });

    it("acceptMembership needs a pending invite", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await expect(orgs.connect(others[1]).acceptMembership(orgId))
        .to.be.revertedWithCustomError(orgs, "InviteNotFound")
        .withArgs(orgId, others[1].address);
      await orgs.connect(others[0]).addMember(orgId, others[1].address);
      await expect(orgs.connect(others[2]).acceptMembership(orgId))
        .to.be.revertedWithCustomError(orgs, "InviteNotFound")
        .withArgs(orgId, others[2].address);
    });

    it("removeMember cancels a pending invite", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await orgs.connect(others[0]).addMember(orgId, others[1].address);
      await expect(orgs.connect(others[0]).removeMember(orgId, others[1].address))
        .to.emit(orgs, "InviteCancelled")
        .withArgs(orgId, others[1].address);
      await expect(orgs.connect(others[1]).acceptMembership(orgId)).to.be.revertedWithCustomError(orgs, "InviteNotFound");
    });

    it("an org admin can't bind another account without its consent", async function () {
      const { orgs, roles, others } = reg;
      const attackerOrg = await registerOrg(reg, others[0]);
      await orgs.connect(others[0]).addMember(attackerOrg, others[1].address);
      await orgs.connect(others[0]).addMember(attackerOrg, others[2].address);
      const victimOrg = await registerOrg(reg, others[1]);
      expect(await orgs.isAdmin(victimOrg, others[1].address)).to.equal(true);
      await orgs.connect(roles.governance).replaceAdmin(victimOrg, others[2].address);
      expect(await orgs.isAdmin(victimOrg, others[2].address)).to.equal(true);
      await expect(orgs.connect(others[2]).acceptMembership(attackerOrg))
        .to.be.revertedWithCustomError(orgs, "AccountInAnotherOrg")
        .withArgs(others[2].address, victimOrg);
    });

    it("a member can leave, the admin can't", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await expect(orgs.connect(others[1]).leaveOrg()).to.emit(orgs, "MemberRemoved").withArgs(orgId, others[1].address);
      expect(await orgs.isMember(orgId, others[1].address)).to.equal(false);
      await expect(orgs.connect(others[1]).leaveOrg()).to.be.revertedWithCustomError(orgs, "MemberNotFound");
      await expect(orgs.connect(others[0]).leaveOrg())
        .to.be.revertedWithCustomError(orgs, "AdminCannotLeave")
        .withArgs(orgId);
    });

    it("only the admin manages members", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      for (const caller of [others[1], roles.governance]) {
        await expect(orgs.connect(caller).addMember(orgId, others[2].address))
          .to.be.revertedWithCustomError(orgs, "NotOrgAdmin")
          .withArgs(orgId, caller.address);
        await expect(orgs.connect(caller).removeMember(orgId, others[1].address))
          .to.be.revertedWithCustomError(orgs, "NotOrgAdmin")
          .withArgs(orgId, caller.address);
      }
      await expect(orgs.connect(others[0]).addMember(uuidV4(), others[2].address)).to.be.revertedWithCustomError(
        orgs,
        "NotOrgAdmin",
      );
    });

    it("addMember rejects the zero address", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await expect(orgs.connect(others[0]).addMember(orgId, ethers.ZeroAddress)).to.be.revertedWithCustomError(
        orgs,
        "ZeroMember",
      );
    });

    it("an account belongs to at most one org", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      const otherOrg = await registerOrg(reg, others[2]);
      await orgs.connect(others[2]).addMember(otherOrg, others[1].address);
      await addMember(reg, others[0], orgId, others[1]);
      await expect(orgs.connect(others[1]).acceptMembership(otherOrg))
        .to.be.revertedWithCustomError(orgs, "AccountInAnotherOrg")
        .withArgs(others[1].address, orgId);
      await expect(orgs.connect(others[0]).addMember(orgId, others[1].address))
        .to.be.revertedWithCustomError(orgs, "MemberExists")
        .withArgs(orgId, others[1].address);
      await expect(orgs.connect(others[0]).addMember(orgId, others[0].address))
        .to.be.revertedWithCustomError(orgs, "MemberExists")
        .withArgs(orgId, others[0].address);
      await expect(orgs.connect(others[2]).addMember(otherOrg, others[1].address))
        .to.be.revertedWithCustomError(orgs, "AccountInAnotherOrg")
        .withArgs(others[1].address, orgId);
      await expect(orgs.connect(others[2]).addMember(otherOrg, others[0].address))
        .to.be.revertedWithCustomError(orgs, "AccountInAnotherOrg")
        .withArgs(others[0].address, orgId);
    });

    it("removeMember rejects the admin, outsiders and members of other orgs", async function () {
      const { orgs, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      const otherOrg = await registerOrg(reg, others[2]);
      await addMember(reg, others[2], otherOrg, others[3]);
      for (const account of [others[0], others[1], others[3]]) {
        await expect(orgs.connect(others[0]).removeMember(orgId, account.address))
          .to.be.revertedWithCustomError(orgs, "MemberNotFound")
          .withArgs(orgId, account.address);
      }
    });

    it("joining is closed unless the org is PENDING or APPROVED, removing and leaving are not", async function () {
      const { orgs, roles, others } = reg;
      for (const [i, status] of [Status.REVOKED, Status.ARCHIVED, Status.SUSPENDED].entries()) {
        const admin = others[3 * i];
        const member = others[3 * i + 1];
        const leaver = others[3 * i + 2];
        const orgId = await registerOrg(reg, admin);
        await addMember(reg, admin, orgId, member);
        await addMember(reg, admin, orgId, leaver);
        await orgs.connect(admin).addMember(orgId, others[10].address);
        await orgs.connect(roles.governance).setOrgStatus(orgId, status);
        await expect(orgs.connect(admin).addMember(orgId, others[11].address))
          .to.be.revertedWithCustomError(orgs, "OrgClosed")
          .withArgs(orgId);
        expect(await orgs.isInvited(orgId, others[10].address)).to.equal(false);
        await expect(orgs.connect(others[10]).acceptMembership(orgId))
          .to.be.revertedWithCustomError(orgs, "InviteNotFound")
          .withArgs(orgId, others[10].address);
        await expect(orgs.connect(admin).removeMember(orgId, others[10].address))
          .to.be.revertedWithCustomError(orgs, "MemberNotFound")
          .withArgs(orgId, others[10].address);
        await orgs.connect(admin).removeMember(orgId, member.address);
        expect(await orgs.isMember(orgId, member.address)).to.equal(false);
        await orgs.connect(leaver).leaveOrg();
      }
    });

    it("an invite made before suspend, replaceAdmin and re-approval can't be accepted", async function () {
      const { orgs, roles, others } = reg;
      const [badAdmin, plantA, plantB, newAdmin, staff] = others;
      const orgId = await registerOrg(reg, badAdmin);
      await orgs.connect(badAdmin).addMember(orgId, plantA.address);
      const gov = orgs.connect(roles.governance);
      await expect(gov.setOrgStatus(orgId, Status.SUSPENDED)).to.emit(orgs, "PendingCleared").withArgs(orgId, 1n);
      await expect(orgs.connect(badAdmin).addMember(orgId, plantB.address))
        .to.be.revertedWithCustomError(orgs, "OrgClosed")
        .withArgs(orgId);
      await expect(orgs.connect(badAdmin).transferAdmin(orgId, plantB.address))
        .to.be.revertedWithCustomError(orgs, "OrgClosed")
        .withArgs(orgId);
      await gov.replaceAdmin(orgId, newAdmin.address);
      await gov.setOrgStatus(orgId, Status.APPROVED);
      expect(await orgs.isInvited(orgId, plantA.address)).to.equal(false);
      await expect(orgs.connect(plantA).acceptMembership(orgId))
        .to.be.revertedWithCustomError(orgs, "InviteNotFound")
        .withArgs(orgId, plantA.address);
      await orgs.connect(newAdmin).addMember(orgId, plantA.address);
      await orgs.connect(newAdmin).addMember(orgId, staff.address);
      await orgs.connect(staff).acceptMembership(orgId);
      expect(await orgs.isMember(orgId, staff.address)).to.equal(true);
    });

    it("a voluntary admin handover drops the old admin's pending invites", async function () {
      const { orgs, others } = reg;
      const [oldAdmin, spare, successor] = others;
      const orgId = await registerOrg(reg, oldAdmin);
      await orgs.connect(oldAdmin).addMember(orgId, spare.address);
      await orgs.connect(oldAdmin).transferAdmin(orgId, successor.address);
      expect(await orgs.isInvited(orgId, spare.address)).to.equal(true);
      await orgs.connect(successor).acceptAdmin(orgId);
      expect(await orgs.isInvited(orgId, spare.address)).to.equal(false);
      await expect(orgs.connect(spare).acceptMembership(orgId)).to.be.revertedWithCustomError(orgs, "InviteNotFound");
      await orgs.connect(successor).addMember(orgId, spare.address);
      await orgs.connect(spare).acceptMembership(orgId);
      expect(await orgs.isMember(orgId, spare.address)).to.equal(true);
    });

    it("membership does not depend on org status", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await orgs.connect(roles.governance).setOrgStatus(orgId, Status.SUSPENDED);
      expect(await orgs.isMember(orgId, others[0].address)).to.equal(true);
      expect(await orgs.isMember(orgId, others[1].address)).to.equal(true);
      expect(await orgs.isMember(ethers.ZeroHash.slice(0, 34), others[9].address)).to.equal(false);
      await orgs.connect(roles.governance).setOrgStatus(orgId, Status.APPROVED);
      await addMember(reg, others[0], orgId, others[2]);
    });
  });

  describe("views", function () {
    it("missing orgs", async function () {
      const { orgs } = reg;
      const missing = uuidV4();
      await expect(orgs.getOrg(missing)).to.be.revertedWithCustomError(orgs, "OrgNotFound").withArgs(missing);
      expect(await orgs.exists(missing)).to.equal(false);
      expect(await orgs.statusOf(missing)).to.equal(Status.NONE);
      expect(await orgs.isAdmin(missing, ethers.ZeroAddress)).to.equal(false);
    });
  });

  describe("pause", function () {
    it("blocks every write", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await orgs.connect(others[0]).addMember(orgId, others[6].address);
      await orgs.connect(others[0]).transferAdmin(orgId, others[7].address);
      await expectPauseRoles(orgs, roles, others[5]);
      const gov = orgs.connect(roles.governance);
      const admin = orgs.connect(others[0]);
      const calls = [
        () => gov.registerOrg(uuidV4(), others[4].address, "x", ALL_CAPS, Status.APPROVED),
        () => gov.setOrgStatus(orgId, Status.SUSPENDED),
        () => gov.setCapabilities(orgId, NO_CAPS),
        () => gov.replaceAdmin(orgId, others[4].address),
        () => admin.transferAdmin(orgId, others[4].address),
        () => orgs.connect(others[7]).acceptAdmin(orgId),
        () => admin.cancelAdminTransfer(orgId),
        () => admin.addMember(orgId, others[4].address),
        () => admin.removeMember(orgId, others[1].address),
        () => orgs.connect(others[6]).acceptMembership(orgId),
        () => orgs.connect(others[1]).leaveOrg(),
      ];
      for (const call of calls) await expect(call()).to.be.revertedWithCustomError(orgs, "EnforcedPause");
      await unpause(orgs, roles);
      await admin.addMember(orgId, others[4].address);
    });
  });

  describe("upgrades and storage", function () {
    it("only UPGRADER_ROLE upgrades", async function () {
      await expectUpgradeOnlyByUpgrader("KanonOrgRegistry", reg.orgs, reg.roles, reg.others[0]);
      expect(await reg.orgs.governanceOrgId()).to.equal(reg.governanceOrgId);
    });

    it("uses the ERC-7201 slot", async function () {
      const slot = erc7201Slot("kanon.v2.KanonOrgRegistry");
      expect(slot).to.equal("0x4daa810e50b41eeba1d04e998bc02c4b7276eadb6b3b31218a48d60f7dfffa00");
      expect(await storageAt(reg.orgs, slotOffset(slot, 2))).to.equal(ethers.zeroPadValue(reg.governanceOrgId, 32));
    });

    it("keeps each OrgStorage field at its documented offset", async function () {
      const { orgs, others } = reg;
      const slot = erc7201Slot("kanon.v2.KanonOrgRegistry");
      const coder = ethers.AbiCoder.defaultAbiCoder();
      const at = (keyType: string, key: string, offset: number): string =>
        ethers.keccak256(coder.encode([keyType, "uint256"], [key, BigInt(slot) + BigInt(offset)]));
      const nested = (orgId: string, account: string, offset: number): string =>
        ethers.keccak256(coder.encode(["address", "bytes32"], [account, at("bytes16", orgId, offset)]));
      const orgId = await registerOrg(reg, others[0]);
      await orgs.connect(others[0]).addMember(orgId, others[1].address);
      await orgs.connect(others[0]).transferAdmin(orgId, others[2].address);

      const orgWord = await storageAt(orgs, at("bytes16", orgId, 0));
      expect(ethers.dataSlice(orgWord, 12)).to.equal(others[0].address.toLowerCase());
      expect(await storageAt(orgs, at("address", others[0].address, 1))).to.equal(ethers.zeroPadValue(orgId, 32));
      expect(BigInt(await storageAt(orgs, nested(orgId, others[1].address, 3)))).to.equal(1n);
      expect(BigInt(await storageAt(orgs, at("bytes16", orgId, 4)))).to.equal(0n);
      expect(await storageAt(orgs, at("bytes16", orgId, 5))).to.equal(addressWord(others[2].address));
      await orgs.connect(reg.roles.governance).setOrgStatus(orgId, Status.SUSPENDED);
      expect(BigInt(await storageAt(orgs, at("bytes16", orgId, 4)))).to.equal(1n);
    });
  });
});
