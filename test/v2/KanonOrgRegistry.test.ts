import { expect } from "chai";
import hre, { ethers, upgrades } from "hardhat";
import { loadFixture, setBalance, setCode, setStorageAt } from "@nomicfoundation/hardhat-toolbox/network-helpers";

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
  minimalDidDoc,
  registerApprovedDid,
  registerOrg,
  rolesArg,
  slotOffset,
  storageAt,
  unpause,
  uuidV4,
} from "./helpers";
import preRotationVector from "./vectors/pre-rotation-v2.json";

const PROXY_FQN = "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy";
const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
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

  async function nextAdminDigest(
    orgId: string,
    nextAdmin: string,
    salt: string,
    bind: { chainId?: bigint; registry?: string } = {},
  ): Promise<string> {
    const chainId = bind.chainId ?? (await ethers.provider.getNetwork()).chainId;
    const registry = bind.registry ?? (await reg.orgs.getAddress());
    return ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "address", "bytes16", "address", "bytes32"],
        [chainId, registry, orgId, nextAdmin, salt],
      ),
    );
  }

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

  describe("admin pre-rotation", function () {
    const SALT = ethers.id("salt 1");
    const NO_ORG = ethers.ZeroHash.slice(0, 34);

    it("commitNextAdmin is org admin only, refuses a zero digest and commits once", async function () {
      const { orgs, roles, others } = reg;
      const [admin, member, next, outsider] = others;
      const orgId = await registerOrg(reg, admin);
      await addMember(reg, admin, orgId, member);
      const digest = await nextAdminDigest(orgId, next.address, SALT);
      for (const caller of [member, roles.governance, outsider, next]) {
        await expect(orgs.connect(caller).commitNextAdmin(orgId, digest))
          .to.be.revertedWithCustomError(orgs, "NotOrgAdmin")
          .withArgs(orgId, caller.address);
      }
      await expect(orgs.connect(admin).commitNextAdmin(orgId, ethers.ZeroHash)).to.be.revertedWithCustomError(orgs, "ZeroDigest");
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(ethers.ZeroHash);
      await expect(orgs.connect(admin).commitNextAdmin(orgId, digest)).to.emit(orgs, "NextAdminCommitted").withArgs(orgId, digest);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(digest);
      for (const again of [digest, await nextAdminDigest(orgId, outsider.address, SALT)]) {
        await expect(orgs.connect(admin).commitNextAdmin(orgId, again))
          .to.be.revertedWithCustomError(orgs, "NextAdminAlreadyCommitted")
          .withArgs(orgId);
      }
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(digest);
    });

    it("commitNextAdmin needs the org PENDING or APPROVED", async function () {
      const { orgs, roles, others } = reg;
      const pending = await registerOrg(reg, others[0], ALL_CAPS, Status.PENDING);
      await expect(orgs.connect(others[0]).commitNextAdmin(pending, await nextAdminDigest(pending, others[1].address, SALT))).to.emit(
        orgs,
        "NextAdminCommitted",
      );
      for (const [i, status] of [Status.SUSPENDED, Status.REVOKED, Status.ARCHIVED].entries()) {
        const admin = others[2 + i];
        const orgId = await registerOrg(reg, admin);
        await orgs.connect(roles.governance).setOrgStatus(orgId, status);
        await expect(orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, others[1].address, SALT)))
          .to.be.revertedWithCustomError(orgs, "OrgClosed")
          .withArgs(orgId);
      }
    });

    it("commitNextAdmin refuses the governance org, so no hidden key can take it without a vote", async function () {
      const { orgs, roles, governanceOrgId, others } = reg;
      const hidden = others[0];
      const digest = await nextAdminDigest(governanceOrgId, hidden.address, SALT);
      await expect(orgs.connect(roles.governance).commitNextAdmin(governanceOrgId, digest))
        .to.be.revertedWithCustomError(orgs, "GovernanceOrgNoPreRotation")
        .withArgs(governanceOrgId);
      expect(await orgs.nextAdminDigestOf(governanceOrgId)).to.equal(ethers.ZeroHash);
      await expect(orgs.connect(hidden).rotateAdmin(governanceOrgId, SALT, ethers.id("new next")))
        .to.be.revertedWithCustomError(orgs, "NextAdminMismatch")
        .withArgs(governanceOrgId, hidden.address);
      expect(await orgs.isAdmin(governanceOrgId, roles.governance.address)).to.equal(true);
    });

    it("rotates with the digest pinned in test/v2/vectors/pre-rotation-v2.json", async function () {
      const { roles, others } = reg;
      const v = preRotationVector;
      const chainId = BigInt(v.chainId);
      expect(await nextAdminDigest(v.orgId, v.nextAdmin, v.salt, { chainId, registry: v.orgRegistry })).to.equal(v.digest);
      expect((await ethers.provider.getNetwork()).chainId).to.equal(chainId);

      const impl = await ethers.deployContract("KanonOrgRegistry");
      await setCode(v.orgRegistry, (await hre.artifacts.readArtifact(PROXY_FQN)).deployedBytecode);
      await setStorageAt(v.orgRegistry, IMPLEMENTATION_SLOT, ethers.zeroPadValue(await impl.getAddress(), 32));
      const orgs = await ethers.getContractAt("KanonOrgRegistry", v.orgRegistry);
      await orgs.initialize(rolesArg(roles), uuidV4(), "Vector VDR");
      const admin = others[0];
      await orgs.connect(roles.governance).registerOrg(v.orgId, admin.address, "Vector Org", ALL_CAPS, Status.APPROVED);
      await orgs.connect(admin).commitNextAdmin(v.orgId, v.digest);
      await setBalance(v.nextAdmin, ethers.parseEther("1"));
      const next = await ethers.getImpersonatedSigner(v.nextAdmin);
      await expect(orgs.connect(next).rotateAdmin(v.orgId, v.salt, ethers.id("new next")))
        .to.emit(orgs, "AdminRotated")
        .withArgs(v.orgId, admin.address, v.nextAdmin, ethers.id("new next"));
    });

    it("the committed next admin takes the org with its salt and commits the one after it", async function () {
      const { orgs, others } = reg;
      const [admin, next, third] = others;
      const orgId = await registerOrg(reg, admin);
      await orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, next.address, SALT));
      const salt2 = ethers.id("salt 2");
      const after = await nextAdminDigest(orgId, third.address, salt2);
      await expect(orgs.connect(next).rotateAdmin(orgId, SALT, after))
        .to.emit(orgs, "OrgAdminChanged")
        .withArgs(orgId, admin.address, next.address, false)
        .and.to.emit(orgs, "AdminRotated")
        .withArgs(orgId, admin.address, next.address, after);
      expect(await orgs.isAdmin(orgId, next.address)).to.equal(true);
      expect(await orgs.orgOf(next.address)).to.equal(orgId);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(after);

      const last = await nextAdminDigest(orgId, others[3].address, ethers.id("salt 3"));
      await expect(orgs.connect(third).rotateAdmin(orgId, salt2, last))
        .to.emit(orgs, "AdminRotated")
        .withArgs(orgId, next.address, third.address, last);
      expect(await orgs.isAdmin(orgId, third.address)).to.equal(true);
      expect(await orgs.isMember(orgId, next.address)).to.equal(false);
    });

    it("rotateAdmin refuses a wrong sender, salt, org id, chain id or registry", async function () {
      const { orgs, dids, others } = reg;
      const [admin, next, intruder] = others;
      const orgId = await registerOrg(reg, admin);
      await orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, next.address, SALT));
      const newNext = ethers.id("new next");
      for (const [caller, salt] of [
        [intruder, SALT],
        [admin, SALT],
        [next, ethers.id("wrong salt")],
      ] as const) {
        await expect(orgs.connect(caller).rotateAdmin(orgId, salt, newNext))
          .to.be.revertedWithCustomError(orgs, "NextAdminMismatch")
          .withArgs(orgId, caller.address);
      }

      const chainId = (await ethers.provider.getNetwork()).chainId;
      const misbound = [
        () => nextAdminDigest(orgId, next.address, SALT),
        (id: string) => nextAdminDigest(id, next.address, SALT, { chainId: chainId + 1n }),
        async (id: string) => nextAdminDigest(id, next.address, SALT, { registry: await dids.getAddress() }),
      ];
      for (const [i, digestFor] of misbound.entries()) {
        const otherAdmin = others[3 + i];
        const otherOrg = await registerOrg(reg, otherAdmin);
        await orgs.connect(otherAdmin).commitNextAdmin(otherOrg, await digestFor(otherOrg));
        await expect(orgs.connect(next).rotateAdmin(otherOrg, SALT, newNext))
          .to.be.revertedWithCustomError(orgs, "NextAdminMismatch")
          .withArgs(otherOrg, next.address);
      }
      await expect(orgs.connect(next).rotateAdmin(uuidV4(), SALT, newNext)).to.be.revertedWithCustomError(orgs, "NextAdminMismatch");
      await orgs.connect(next).rotateAdmin(orgId, SALT, newNext);
      expect(await orgs.isAdmin(orgId, next.address)).to.equal(true);
    });

    it("rotateAdmin refuses a zero next digest", async function () {
      const { orgs, others } = reg;
      const [admin, next] = others;
      const orgId = await registerOrg(reg, admin);
      const digest = await nextAdminDigest(orgId, next.address, SALT);
      await orgs.connect(admin).commitNextAdmin(orgId, digest);
      await expect(orgs.connect(next).rotateAdmin(orgId, SALT, ethers.ZeroHash)).to.be.revertedWithCustomError(orgs, "ZeroDigest");
      expect(await orgs.isAdmin(orgId, admin.address)).to.equal(true);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(digest);
    });

    it("rotateAdmin refuses a next admin in another org, so a cold key shared by two orgs rotates only one", async function () {
      const { orgs, others } = reg;
      const [adminA, adminB, shared, adminC, coldC] = others;
      const orgA = await registerOrg(reg, adminA);
      const orgB = await registerOrg(reg, adminB);
      await orgs.connect(adminA).commitNextAdmin(orgA, await nextAdminDigest(orgA, shared.address, SALT));
      await orgs.connect(adminB).commitNextAdmin(orgB, await nextAdminDigest(orgB, shared.address, SALT));
      await orgs.connect(shared).rotateAdmin(orgA, SALT, ethers.id("new next"));
      await expect(orgs.connect(shared).rotateAdmin(orgB, SALT, ethers.id("new next")))
        .to.be.revertedWithCustomError(orgs, "AdminIsMemberOfAnotherOrg")
        .withArgs(shared.address);
      await expect(orgs.connect(adminB).transferAdmin(orgB, others[5].address)).to.be.revertedWithCustomError(orgs, "PreRotationActive");

      const orgC = await registerOrg(reg, adminC);
      await orgs.connect(adminC).commitNextAdmin(orgC, await nextAdminDigest(orgC, coldC.address, SALT));
      await registerOrg(reg, coldC);
      await expect(orgs.connect(coldC).rotateAdmin(orgC, SALT, ethers.id("new next")))
        .to.be.revertedWithCustomError(orgs, "AdminIsMemberOfAnotherOrg")
        .withArgs(coldC.address);
    });

    it("removeMember and leaveOrg leave a commitment alone, so a committed former member can still rotate in", async function () {
      const { orgs, others } = reg;
      const [adminA, removed, adminB, departed] = others;
      const orgA = await registerOrg(reg, adminA);
      const orgB = await registerOrg(reg, adminB);
      for (const [admin, orgId, member] of [[adminA, orgA, removed], [adminB, orgB, departed]] as const) {
        await addMember(reg, admin, orgId, member);
        await orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, member.address, SALT));
      }
      await orgs.connect(adminA).removeMember(orgA, removed.address);
      await orgs.connect(departed).leaveOrg();
      for (const [orgId, member] of [[orgA, removed], [orgB, departed]] as const) {
        expect(await orgs.isMember(orgId, member.address)).to.equal(false);
        await expect(orgs.connect(member).rotateAdmin(orgId, SALT, ethers.id("new next"))).to.emit(orgs, "AdminRotated");
      }
    });

    it("a commitment to the current admin can't rotate (SameAdmin), so the org is stuck until governance replaceAdmin", async function () {
      const { orgs, roles, others } = reg;
      const [admin, offeree, rescue] = others;
      const orgId = await registerOrg(reg, admin);
      const digest = await nextAdminDigest(orgId, admin.address, SALT);
      await orgs.connect(admin).commitNextAdmin(orgId, digest);
      await expect(orgs.connect(admin).rotateAdmin(orgId, SALT, ethers.id("new next"))).to.be.revertedWithCustomError(orgs, "SameAdmin");
      await expect(orgs.connect(admin).transferAdmin(orgId, offeree.address))
        .to.be.revertedWithCustomError(orgs, "PreRotationActive")
        .withArgs(orgId);
      await expect(orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, offeree.address, SALT)))
        .to.be.revertedWithCustomError(orgs, "NextAdminAlreadyCommitted")
        .withArgs(orgId);
      expect(await orgs.isAdmin(orgId, admin.address)).to.equal(true);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(digest);

      await expect(orgs.connect(roles.governance).replaceAdmin(orgId, rescue.address)).to.emit(orgs, "NextAdminCleared").withArgs(orgId);
      await expect(orgs.connect(rescue).transferAdmin(orgId, offeree.address))
        .to.emit(orgs, "AdminTransferStarted")
        .withArgs(orgId, rescue.address, offeree.address);
    });

    it("after a rotation the old admin has no rights or membership and every pending invite and offer is gone", async function () {
      const { orgs, dids, others } = reg;
      const [admin, member, invitee, offeree, next] = others;
      const orgId = await registerOrg(reg, admin);
      await registerApprovedDid(reg, admin, orgId);
      await addMember(reg, admin, orgId, member);
      await orgs.connect(admin).addMember(orgId, invitee.address);
      await orgs.connect(admin).transferAdmin(orgId, offeree.address);
      await orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, next.address, SALT));

      await expect(orgs.connect(next).rotateAdmin(orgId, SALT, ethers.id("new next")))
        .to.emit(orgs, "PendingCleared")
        .withArgs(orgId, 1n);
      expect(await orgs.isAdmin(orgId, admin.address)).to.equal(false);
      expect(await orgs.isMember(orgId, admin.address)).to.equal(false);
      expect(await orgs.orgOf(admin.address)).to.equal(NO_ORG);
      expect(await orgs.isMember(orgId, member.address)).to.equal(true);
      expect(await orgs.isInvited(orgId, invitee.address)).to.equal(false);
      expect(await orgs.pendingAdminOf(orgId)).to.equal(ethers.ZeroAddress);
      await expect(orgs.connect(invitee).acceptMembership(orgId)).to.be.revertedWithCustomError(orgs, "InviteNotFound");
      await expect(orgs.connect(offeree).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "NotPendingAdmin");
      for (const call of [
        () => orgs.connect(admin).addMember(orgId, others[6].address),
        () => orgs.connect(admin).removeMember(orgId, member.address),
        () => orgs.connect(admin).commitNextAdmin(orgId, ethers.id("x")),
      ]) {
        await expect(call()).to.be.revertedWithCustomError(orgs, "NotOrgAdmin").withArgs(orgId, admin.address);
      }
      await expect(dids.connect(admin).updateDid(orgId, minimalDidDoc()))
        .to.be.revertedWithCustomError(dids, "NotOrgAdmin")
        .withArgs(orgId, admin.address);
      await dids.connect(next).updateDid(orgId, minimalDidDoc());
    });

    it("transferAdmin and acceptAdmin are blocked while a next admin is committed", async function () {
      const { orgs, others } = reg;
      const [admin, offeree, next, other] = others;
      const orgId = await registerOrg(reg, admin);
      await orgs.connect(admin).transferAdmin(orgId, offeree.address);
      await orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, next.address, SALT));
      await expect(orgs.connect(offeree).acceptAdmin(orgId)).to.be.revertedWithCustomError(orgs, "PreRotationActive").withArgs(orgId);
      await expect(orgs.connect(admin).transferAdmin(orgId, other.address))
        .to.be.revertedWithCustomError(orgs, "PreRotationActive")
        .withArgs(orgId);
      await expect(orgs.connect(admin).cancelAdminTransfer(orgId)).to.emit(orgs, "AdminTransferCancelled").withArgs(orgId, offeree.address);

      await orgs.connect(next).rotateAdmin(orgId, SALT, ethers.id("new next"));
      await expect(orgs.connect(next).transferAdmin(orgId, other.address))
        .to.be.revertedWithCustomError(orgs, "PreRotationActive")
        .withArgs(orgId);
    });

    it("governance replaceAdmin clears the digest, and the new admin can commit again", async function () {
      const { orgs, roles, others } = reg;
      const [admin, next, rescue, next2, offeree] = others;
      const gov = orgs.connect(roles.governance);
      const orgId = await registerOrg(reg, admin);
      await orgs.connect(admin).commitNextAdmin(orgId, await nextAdminDigest(orgId, next.address, SALT));
      await expect(gov.replaceAdmin(orgId, rescue.address))
        .to.emit(orgs, "OrgAdminChanged")
        .withArgs(orgId, admin.address, rescue.address, true)
        .and.to.emit(orgs, "NextAdminCleared")
        .withArgs(orgId);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(ethers.ZeroHash);
      await expect(orgs.connect(next).rotateAdmin(orgId, SALT, ethers.id("new next")))
        .to.be.revertedWithCustomError(orgs, "NextAdminMismatch")
        .withArgs(orgId, next.address);

      await orgs.connect(rescue).transferAdmin(orgId, offeree.address);
      await orgs.connect(rescue).cancelAdminTransfer(orgId);
      const digest2 = await nextAdminDigest(orgId, next2.address, ethers.id("salt 2"));
      await expect(orgs.connect(rescue).commitNextAdmin(orgId, digest2)).to.emit(orgs, "NextAdminCommitted").withArgs(orgId, digest2);
      await expect(orgs.connect(next2).rotateAdmin(orgId, ethers.id("salt 2"), ethers.id("new next")))
        .to.emit(orgs, "AdminRotated")
        .withArgs(orgId, rescue.address, next2.address, ethers.id("new next"));

      const plain = await registerOrg(reg, others[5]);
      await expect(gov.replaceAdmin(plain, others[6].address)).to.not.emit(orgs, "NextAdminCleared");
    });

    it("a thief holding the current admin key can't change or clear the digest or move the admin", async function () {
      const { orgs, others } = reg;
      const [issuer, next, thiefNext] = others;
      const orgId = await registerOrg(reg, issuer);
      const digest = await nextAdminDigest(orgId, next.address, SALT);
      await orgs.connect(issuer).commitNextAdmin(orgId, digest);

      const thief = orgs.connect(issuer);
      const thiefDigest = await nextAdminDigest(orgId, thiefNext.address, SALT);
      await expect(thief.commitNextAdmin(orgId, thiefDigest)).to.be.revertedWithCustomError(orgs, "NextAdminAlreadyCommitted");
      await expect(thief.commitNextAdmin(orgId, ethers.ZeroHash)).to.be.revertedWithCustomError(orgs, "ZeroDigest");
      await expect(thief.transferAdmin(orgId, thiefNext.address)).to.be.revertedWithCustomError(orgs, "PreRotationActive");
      await expect(thief.rotateAdmin(orgId, SALT, thiefDigest)).to.be.revertedWithCustomError(orgs, "NextAdminMismatch");
      await expect(thief.replaceAdmin(orgId, thiefNext.address)).to.be.revertedWithCustomError(orgs, "AccessControlUnauthorizedAccount");
      // the salt is public once the rotation is in the mempool, but only the committed key can use it
      await expect(orgs.connect(thiefNext).rotateAdmin(orgId, SALT, thiefDigest))
        .to.be.revertedWithCustomError(orgs, "NextAdminMismatch")
        .withArgs(orgId, thiefNext.address);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(digest);

      await orgs.connect(next).rotateAdmin(orgId, SALT, ethers.id("new next"));
      expect(await orgs.isAdmin(orgId, next.address)).to.equal(true);
      expect(await orgs.isMember(orgId, issuer.address)).to.equal(false);
    });

    it("rotateAdmin works in every org status, and status changes keep the digest", async function () {
      const { orgs, dids, roles, others } = reg;
      const gov = orgs.connect(roles.governance);
      const [issuer, next] = others;
      const orgId = await registerOrg(reg, issuer);
      await registerApprovedDid(reg, issuer, orgId);
      const digest = await nextAdminDigest(orgId, next.address, SALT);
      await orgs.connect(issuer).commitNextAdmin(orgId, digest);
      await gov.setOrgStatus(orgId, Status.SUSPENDED);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(digest);
      await expect(orgs.connect(next).rotateAdmin(orgId, SALT, ethers.id("new next"))).to.emit(orgs, "AdminRotated");
      expect(await orgs.statusOf(orgId)).to.equal(Status.SUSPENDED);
      await dids.connect(next).updateDid(orgId, minimalDidDoc());
      await gov.setOrgStatus(orgId, Status.APPROVED);
      expect(await orgs.nextAdminDigestOf(orgId)).to.equal(ethers.id("new next"));

      for (const [i, status] of [Status.PENDING, Status.ARCHIVED, Status.REVOKED].entries()) {
        const [admin, nextAdmin, member] = others.slice(2 + 3 * i, 5 + 3 * i);
        const other = await registerOrg(reg, admin, ALL_CAPS, status === Status.PENDING ? Status.PENDING : Status.APPROVED);
        await addMember(reg, admin, other, member);
        const otherDigest = await nextAdminDigest(other, nextAdmin.address, SALT);
        await orgs.connect(admin).commitNextAdmin(other, otherDigest);
        if (status !== Status.PENDING) await gov.setOrgStatus(other, status);
        expect(await orgs.nextAdminDigestOf(other)).to.equal(otherDigest);
        await expect(orgs.connect(nextAdmin).rotateAdmin(other, SALT, ethers.id("new next"))).to.emit(orgs, "AdminRotated");
        expect(await orgs.statusOf(other)).to.equal(status);
        expect(await orgs.isMember(other, admin.address)).to.equal(false);
        await expect(orgs.connect(admin).removeMember(other, member.address))
          .to.be.revertedWithCustomError(orgs, "NotOrgAdmin")
          .withArgs(other, admin.address);
        await orgs.connect(nextAdmin).removeMember(other, member.address);
      }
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
    it("blocks every write except governance replaceAdmin", async function () {
      const { orgs, roles, others } = reg;
      const orgId = await registerOrg(reg, others[0]);
      await addMember(reg, others[0], orgId, others[1]);
      await orgs.connect(others[0]).addMember(orgId, others[6].address);
      await orgs.connect(others[0]).transferAdmin(orgId, others[7].address);
      const committed = await registerOrg(reg, others[8]);
      const salt = ethers.id("salt");
      await orgs.connect(others[8]).commitNextAdmin(committed, await nextAdminDigest(committed, others[9].address, salt));
      await expectPauseRoles(orgs, roles, others[5]);
      const gov = orgs.connect(roles.governance);
      const admin = orgs.connect(others[0]);
      const calls = [
        () => gov.registerOrg(uuidV4(), others[4].address, "x", ALL_CAPS, Status.APPROVED),
        () => gov.setOrgStatus(orgId, Status.SUSPENDED),
        () => gov.setCapabilities(orgId, NO_CAPS),
        () => admin.transferAdmin(orgId, others[4].address),
        () => orgs.connect(others[7]).acceptAdmin(orgId),
        () => admin.cancelAdminTransfer(orgId),
        () => admin.addMember(orgId, others[4].address),
        () => admin.removeMember(orgId, others[1].address),
        () => orgs.connect(others[6]).acceptMembership(orgId),
        () => orgs.connect(others[1]).leaveOrg(),
        () => admin.commitNextAdmin(orgId, ethers.id("digest")),
        () => orgs.connect(others[9]).rotateAdmin(committed, salt, ethers.id("next")),
      ];
      for (const call of calls) await expect(call()).to.be.revertedWithCustomError(orgs, "EnforcedPause");
      await expect(admin.replaceAdmin(orgId, others[3].address)).to.be.revertedWithCustomError(orgs, "AccessControlUnauthorizedAccount");
      await gov.replaceAdmin(orgId, others[3].address);
      expect(await orgs.isAdmin(orgId, others[3].address)).to.equal(true);
      expect(await orgs.isAdmin(orgId, others[0].address)).to.equal(false);
      await unpause(orgs, roles);
      await orgs.connect(others[3]).addMember(orgId, others[4].address);
      await orgs.connect(others[9]).rotateAdmin(committed, salt, ethers.id("next"));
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
      const digest = ethers.id("next admin");
      await orgs.connect(others[0]).commitNextAdmin(orgId, digest);

      const orgWord = await storageAt(orgs, at("bytes16", orgId, 0));
      expect(ethers.dataSlice(orgWord, 12)).to.equal(others[0].address.toLowerCase());
      expect(await storageAt(orgs, at("address", others[0].address, 1))).to.equal(ethers.zeroPadValue(orgId, 32));
      expect(BigInt(await storageAt(orgs, nested(orgId, others[1].address, 3)))).to.equal(1n);
      expect(BigInt(await storageAt(orgs, at("bytes16", orgId, 4)))).to.equal(0n);
      expect(await storageAt(orgs, at("bytes16", orgId, 5))).to.equal(addressWord(others[2].address));
      expect(await storageAt(orgs, at("bytes16", orgId, 6))).to.equal(digest);
      await orgs.connect(reg.roles.governance).setOrgStatus(orgId, Status.SUSPENDED);
      expect(BigInt(await storageAt(orgs, at("bytes16", orgId, 4)))).to.equal(1n);
      expect(await storageAt(orgs, at("bytes16", orgId, 6))).to.equal(digest);
    });
  });
});
