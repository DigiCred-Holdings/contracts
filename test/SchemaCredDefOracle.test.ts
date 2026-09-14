import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { keccak256 } from "ethers";

import {
  deploySystem,
  setupApprovedOrg,
  setupApprovedOrgWithAdmin,
  DeployedSystem,
} from "./helpers/fixtures";

describe("SchemaCredDefOracle + delegated cred-def registration", () => {
  const schemaId = keccak256(ethers.toUtf8Bytes("Transcript-v1"));
  const schemaHash = keccak256(ethers.toUtf8Bytes("schema-content"));
  const uri = "ipfs://Qm-schema";
  const issuerPubKey = ethers.hexlify(ethers.randomBytes(96)); // BLS12-381 G2 compressed
  const credDefId = keccak256(ethers.toUtf8Bytes("cd-1"));
  const credDefId2 = keccak256(ethers.toUtf8Bytes("cd-2"));

  // ownerOrg owns the schema (admin = orgAdmin, member = member1);
  // writerOrg is a separate approved org (admin = member2, member = holder).
  async function setup(sys: DeployedSystem): Promise<{ ownerOrg: string; writerOrg: string }> {
    const ownerOrg = await setupApprovedOrg(sys, [sys.member1]);
    await sys.schemaRegistry.connect(sys.orgAdmin).registerSchema(ownerOrg, schemaId, schemaHash, uri);
    const writerOrg = await setupApprovedOrgWithAdmin(sys, sys.member2, [sys.holder]);
    return { ownerOrg, writerOrg };
  }

  // ────────────────────────────── oracle allowlist ──────────────────────────────
  describe("oracle allowlist management", () => {
    it("schema owner admin grants a writer; entry + views reflect it", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);

      await expect(sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, true))
        .to.emit(sys.schemaCredDefOracle, "WriterSet")
        .withArgs(schemaId, writerOrg, true, await sys.orgAdmin.getAddress());

      expect(await sys.schemaCredDefOracle.isApprovedWriter(schemaId, writerOrg)).to.equal(true);
      expect(await sys.schemaCredDefOracle.canWrite(schemaId, writerOrg)).to.equal(true);
      const e = await sys.schemaCredDefOracle.getWriter(schemaId, writerOrg);
      expect(e.allowed).to.equal(true);
      expect(e.updatedAt).to.be.greaterThan(0n);
    });

    it("owner org is implicitly allowed (canWrite true, not in the allowlist map)", async () => {
      const sys = await loadFixture(deploySystem);
      const { ownerOrg } = await setup(sys);
      expect(await sys.schemaCredDefOracle.canWrite(schemaId, ownerOrg)).to.equal(true);
      expect(await sys.schemaCredDefOracle.isApprovedWriter(schemaId, ownerOrg)).to.equal(false);
    });

    it("revoking sets allowed = false", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);
      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, true);
      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, false);
      expect(await sys.schemaCredDefOracle.isApprovedWriter(schemaId, writerOrg)).to.equal(false);
      expect(await sys.schemaCredDefOracle.canWrite(schemaId, writerOrg)).to.equal(false);
    });

    it("only the schema owner's org admin can manage the allowlist", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);
      // a stranger
      await expect(sys.schemaCredDefOracle.connect(sys.other).setWriter(schemaId, writerOrg, true))
        .to.be.revertedWithCustomError(sys.schemaCredDefOracle, "NotSchemaOwnerAdmin");
      // a member of the owner org who is NOT its admin
      await expect(sys.schemaCredDefOracle.connect(sys.member1).setWriter(schemaId, writerOrg, true))
        .to.be.revertedWithCustomError(sys.schemaCredDefOracle, "NotSchemaOwnerAdmin");
    });

    it("rejects allowlisting the owner org itself, and zero ids", async () => {
      const sys = await loadFixture(deploySystem);
      const { ownerOrg, writerOrg } = await setup(sys);
      await expect(sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, ownerOrg, true))
        .to.be.revertedWithCustomError(sys.schemaCredDefOracle, "CannotSetOwnerOrg");
      await expect(sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, ethers.ZeroHash, true))
        .to.be.revertedWithCustomError(sys.schemaCredDefOracle, "ZeroOrg");
      await expect(sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(ethers.ZeroHash, writerOrg, true))
        .to.be.revertedWithCustomError(sys.schemaCredDefOracle, "ZeroSchemaId");
    });

    it("setWriter on an unknown schema reverts (SchemaNotFound)", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);
      const unknown = keccak256(ethers.toUtf8Bytes("no-such-schema"));
      await expect(sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(unknown, writerOrg, true))
        .to.be.revertedWithCustomError(sys.schemaRegistry, "SchemaNotFound");
    });
  });

  // ────────────────────────── delegated cred-def registration ──────────────────────────
  describe("delegated cred-def registration", () => {
    it("owner org registers via both the legacy and the As path", async () => {
      const sys = await loadFixture(deploySystem);
      const { ownerOrg } = await setup(sys);
      await expect(
        sys.credDefRegistry
          .connect(sys.member1)
          .registerCredentialDefinition(credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n)
      )
        .to.emit(sys.credDefRegistry, "CredentialDefinitionRegistered")
        .withArgs(credDefId, schemaId, ownerOrg, 1);
      // As-path with the owner org needs no allowlist entry
      await expect(
        sys.credDefRegistry
          .connect(sys.orgAdmin)
          .registerCredentialDefinitionAs(ownerOrg, credDefId2, schemaId, issuerPubKey, 1, "", 0n, 0n)
      )
        .to.emit(sys.credDefRegistry, "CredentialDefinitionRegistered")
        .withArgs(credDefId2, schemaId, ownerOrg, 1);
    });

    it("writer org is rejected until allowlisted, then owns its own cred-def", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);
      await expect(
        sys.credDefRegistry
          .connect(sys.holder)
          .registerCredentialDefinitionAs(writerOrg, credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n)
      ).to.be.revertedWithCustomError(sys.credDefRegistry, "WriterNotApproved");

      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, true);

      await expect(
        sys.credDefRegistry
          .connect(sys.holder)
          .registerCredentialDefinitionAs(writerOrg, credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n)
      )
        .to.emit(sys.credDefRegistry, "CredentialDefinitionRegistered")
        .withArgs(credDefId, schemaId, writerOrg, 1);

      const cd = await sys.credDefRegistry.getCredentialDefinition(credDefId);
      expect(cd.issuerOrg).to.equal(writerOrg); // owned by the WRITER, not the schema owner
      expect(cd.schemaId).to.equal(schemaId);
    });

    it("revoking a writer blocks NEW cred-defs but leaves existing ones intact", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);
      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, true);
      await sys.credDefRegistry
        .connect(sys.holder)
        .registerCredentialDefinitionAs(writerOrg, credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n);

      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, false);

      expect(await sys.credDefRegistry.isActive(credDefId)).to.equal(true); // existing survives
      await expect(
        sys.credDefRegistry
          .connect(sys.holder)
          .registerCredentialDefinitionAs(writerOrg, credDefId2, schemaId, issuerPubKey, 1, "", 0n, 0n)
      ).to.be.revertedWithCustomError(sys.credDefRegistry, "WriterNotApproved");
    });

    it("caller must be a member of the issuer org", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);
      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, true);
      // `other` is not a member of writerOrg
      await expect(
        sys.credDefRegistry
          .connect(sys.other)
          .registerCredentialDefinitionAs(writerOrg, credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n)
      ).to.be.revertedWithCustomError(sys.credDefRegistry, "NotIssuerOrgMember");
    });

    it("rejects a zero issuer org", async () => {
      const sys = await loadFixture(deploySystem);
      await setup(sys);
      await expect(
        sys.credDefRegistry
          .connect(sys.holder)
          .registerCredentialDefinitionAs(ethers.ZeroHash, credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n)
      ).to.be.revertedWithCustomError(sys.credDefRegistry, "ZeroIssuerOrg");
    });

    it("with the oracle unset, only the schema's own org can register", async () => {
      const sys = await loadFixture(deploySystem);
      const { writerOrg } = await setup(sys);
      await sys.credDefRegistry.connect(sys.rootAdmin).setOracle(ethers.ZeroAddress);
      // owner still works (legacy path)
      await sys.credDefRegistry
        .connect(sys.member1)
        .registerCredentialDefinition(credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n);
      // writer blocked because there is no oracle to consult
      await expect(
        sys.credDefRegistry
          .connect(sys.holder)
          .registerCredentialDefinitionAs(writerOrg, credDefId2, schemaId, issuerPubKey, 1, "", 0n, 0n)
      ).to.be.revertedWithCustomError(sys.credDefRegistry, "WriterNotApproved");
    });
  });

  // ────────────────────────────── upgrade safety ──────────────────────────────
  describe("upgrade safety (append-field + gap-shrink)", () => {
    it("upgradeProxy round-trip preserves cred-defs + oracle wiring; new fn still works", async () => {
      const sys = await loadFixture(deploySystem);
      const { ownerOrg, writerOrg } = await setup(sys);
      await sys.credDefRegistry
        .connect(sys.member1)
        .registerCredentialDefinition(credDefId, schemaId, issuerPubKey, 1, "ipfs://cd", 0n, 0n);

      // OZ's upgrades plugin runs the storage-layout compatibility check here and
      // throws if the appended `oracle` field / gap-shrink were unsafe.
      const Factory = await ethers.getContractFactory("CredentialDefinitionRegistry");
      const upgraded = await upgrades.upgradeProxy(await sys.credDefRegistry.getAddress(), Factory);
      await upgraded.waitForDeployment();

      // pre-existing cred-def is byte-identical after the upgrade
      const cd = await upgraded.getCredentialDefinition(credDefId);
      expect(cd.issuerOrg).to.equal(ownerOrg);
      expect(cd.uri).to.equal("ipfs://cd");
      expect(cd.policyMask).to.equal(1);
      // oracle wiring preserved
      expect(await upgraded.oracle()).to.equal(await sys.schemaCredDefOracle.getAddress());

      // and the new delegated path works post-upgrade
      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, true);
      await expect(
        upgraded
          .connect(sys.holder)
          .registerCredentialDefinitionAs(writerOrg, credDefId2, schemaId, issuerPubKey, 1, "", 0n, 0n)
      )
        .to.emit(upgraded, "CredentialDefinitionRegistered")
        .withArgs(credDefId2, schemaId, writerOrg, 1);
    });
  });

  // ────────────────────────── audit fixes (M-2, M-3) ──────────────────────────
  describe("M-2: suspending the schema owner freezes new issuance against its schemas", () => {
    it("blocks a delegated writer once the owner org is suspended, resumes on reactivation", async () => {
      const sys = await loadFixture(deploySystem);
      const { ownerOrg, writerOrg } = await setup(sys);
      await sys.schemaCredDefOracle.connect(sys.orgAdmin).setWriter(schemaId, writerOrg, true);

      await sys.orgRegistry.connect(sys.rootAdmin).suspendOrg(ownerOrg);
      await expect(
        sys.credDefRegistry
          .connect(sys.holder)
          .registerCredentialDefinitionAs(writerOrg, credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n)
      ).to.be.revertedWithCustomError(sys.credDefRegistry, "IssuerOrgNotApprovedOrActive");

      await sys.orgRegistry.connect(sys.rootAdmin).reactivateOrg(ownerOrg);
      await expect(
        sys.credDefRegistry
          .connect(sys.holder)
          .registerCredentialDefinitionAs(writerOrg, credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n)
      )
        .to.emit(sys.credDefRegistry, "CredentialDefinitionRegistered")
        .withArgs(credDefId, schemaId, writerOrg, 1);
    });

    it("leaves already-registered cred-defs active when the owner is suspended", async () => {
      const sys = await loadFixture(deploySystem);
      const { ownerOrg } = await setup(sys);
      await sys.credDefRegistry
        .connect(sys.member1)
        .registerCredentialDefinition(credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n);
      await sys.orgRegistry.connect(sys.rootAdmin).suspendOrg(ownerOrg);
      expect(await sys.credDefRegistry.isActive(credDefId)).to.equal(true);
    });
  });

  describe("M-3: oracle resolves registries through the cred-def registry", () => {
    it("is wired to the cred-def registry it serves", async () => {
      const sys = await loadFixture(deploySystem);
      expect(await sys.schemaCredDefOracle.credDefRegistry()).to.equal(
        await sys.credDefRegistry.getAddress()
      );
    });

    it("no independent registry setters exist on the oracle", async () => {
      const sys = await loadFixture(deploySystem);
      const iface = sys.schemaCredDefOracle.interface;
      expect(iface.hasFunction("setSchemaRegistry")).to.equal(false);
      expect(iface.hasFunction("setOrgRegistry")).to.equal(false);
    });
  });
});
