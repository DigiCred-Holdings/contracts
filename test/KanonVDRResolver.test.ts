import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { keccak256 } from "ethers";

import { deploySystem, setupApprovedOrg, DeployedSystem } from "./helpers/fixtures";

const SLUG = "kanon";
const SLUG2 = "utopia";

async function deployAddressBook(sys: DeployedSystem) {
  const Factory = await ethers.getContractFactory("KanonAddressBook");
  const book = await upgrades.deployProxy(Factory, [await sys.rootAdmin.getAddress()], { kind: "uups" });
  await book.waitForDeployment();
  await book.connect(sys.rootAdmin).setRegistries({
    organizationRegistry: await sys.orgRegistry.getAddress(),
    didRegistry: await sys.didRegistry.getAddress(),
    schemaRegistry: await sys.schemaRegistry.getAddress(),
    credentialDefinitionRegistry: await sys.credDefRegistry.getAddress(),
    merkleStateRegistry: await sys.merkleStateRegistry.getAddress(),
    anonCredsStatusRegistry: await sys.anonCredsStatusRegistry.getAddress(),
    halo2VerifierRegistry: await sys.verifierRegistry.getAddress(),
  });
  return book;
}

async function deployResolver(sys: DeployedSystem) {
  const Factory = await ethers.getContractFactory("KanonVDRResolver");
  const resolver = await upgrades.deployProxy(Factory, [await sys.rootAdmin.getAddress()], { kind: "uups" });
  await resolver.waitForDeployment();
  return resolver;
}

describe("KanonVDRResolver", () => {
  const schemaId = keccak256(ethers.toUtf8Bytes("Transcript-v1"));
  const schemaHash = keccak256(ethers.toUtf8Bytes("schema-content"));
  const credDefId = keccak256(ethers.toUtf8Bytes("cd-1"));
  const issuerPubKey = ethers.hexlify(ethers.randomBytes(96));

  async function fixture() {
    const sys = await loadFixture(deploySystem);
    const book = await deployAddressBook(sys);
    const resolver = await deployResolver(sys);
    await resolver.connect(sys.rootAdmin).registerVdr(SLUG, await book.getAddress(), "Kanon Genesis", "ipfs://meta");
    // seed an org + schema + cred-def in the underlying registries
    const orgId = await setupApprovedOrg(sys, [sys.member1]);
    await sys.schemaRegistry.connect(sys.orgAdmin).registerSchema(orgId, schemaId, schemaHash, "ipfs://s");
    await sys.credDefRegistry
      .connect(sys.member1)
      .registerCredentialDefinition(credDefId, schemaId, issuerPubKey, 1, "", 0n, 0n);
    return { sys, book, resolver, orgId };
  }

  describe("registration + discovery", () => {
    it("registers a VDR and exposes it", async () => {
      const { sys, book, resolver } = await fixture();
      const v = await resolver.getVdr(SLUG);
      expect(v.addressBook).to.equal(await book.getAddress());
      expect(v.slug).to.equal(SLUG);
      expect(v.name).to.equal("Kanon Genesis");
      expect(v.active).to.equal(true);
      expect(await resolver.exists(SLUG)).to.equal(true);
      expect(await resolver.isActive(SLUG)).to.equal(true);
      expect(await resolver.vdrCount()).to.equal(1);
      expect(await resolver.slugAt(0)).to.equal(SLUG);
      expect(await resolver.keyOf(SLUG)).to.equal(keccak256(ethers.toUtf8Bytes(SLUG)));
    });

    it("rejects duplicate slug / empty slug / zero book / non-governance", async () => {
      const { sys, book, resolver } = await fixture();
      const b = await book.getAddress();
      await expect(
        resolver.connect(sys.rootAdmin).registerVdr(SLUG, b, "", "")
      ).to.be.revertedWithCustomError(resolver, "VdrExists");
      await expect(
        resolver.connect(sys.rootAdmin).registerVdr("", b, "", "")
      ).to.be.revertedWithCustomError(resolver, "EmptySlug");
      await expect(
        resolver.connect(sys.rootAdmin).registerVdr("z", ethers.ZeroAddress, "", "")
      ).to.be.revertedWithCustomError(resolver, "ZeroAddressBook");
      await expect(resolver.connect(sys.other).registerVdr("z", b, "", "")).to.be.reverted;
    });

    it("reverts VdrNotFound for unknown slugs", async () => {
      const { resolver } = await fixture();
      await expect(resolver.getVdr("nope")).to.be.revertedWithCustomError(resolver, "VdrNotFound");
      await expect(resolver.addressBookOf("nope")).to.be.revertedWithCustomError(resolver, "VdrNotFound");
      expect(await resolver.exists("nope")).to.equal(false);
    });
  });

  describe("VDR-level resolution", () => {
    it("returns the address book + all registry addresses", async () => {
      const { sys, book, resolver } = await fixture();
      expect(await resolver.addressBookOf(SLUG)).to.equal(await book.getAddress());
      const r = await resolver.registriesOf(SLUG);
      expect(r.organizationRegistry).to.equal(await sys.orgRegistry.getAddress());
      expect(r.schemaRegistry).to.equal(await sys.schemaRegistry.getAddress());
      expect(r.credentialDefinitionRegistry).to.equal(await sys.credDefRegistry.getAddress());
      expect(await resolver.didRegistryOf(SLUG)).to.equal(await sys.didRegistry.getAddress());
      expect(await resolver.schemaRegistryOf(SLUG)).to.equal(await sys.schemaRegistry.getAddress());
      expect(await resolver.organizationRegistryOf(SLUG)).to.equal(await sys.orgRegistry.getAddress());
      expect(await resolver.anonCredsStatusRegistryOf(SLUG)).to.equal(
        await sys.anonCredsStatusRegistry.getAddress()
      );
    });
  });

  describe("resource-level facade", () => {
    it("resolves schema, cred-def and org status through the resolver", async () => {
      const { resolver, orgId } = await fixture();
      const sc = await resolver.resolveSchema(SLUG, schemaId);
      expect(sc.issuerOrg).to.equal(orgId);
      expect(sc.schemaHash).to.equal(schemaHash);
      const cd = await resolver.resolveCredentialDefinition(SLUG, credDefId);
      expect(cd.schemaId).to.equal(schemaId);
      expect(cd.issuerOrg).to.equal(orgId);
      expect(await resolver.isOrgApprovedAndActive(SLUG, orgId)).to.equal(true);
      expect(await resolver.isSchemaActive(SLUG, schemaId)).to.equal(true);
      expect(await resolver.isCredDefActive(SLUG, credDefId)).to.equal(true);
    });

    it("routes DID resolution to the VDR's DID registry", async () => {
      const { sys, resolver } = await fixture();
      const fakeDid = "did:kanon:org:0x" + "11".repeat(32);
      expect(await resolver.isDidActive(SLUG, fakeDid)).to.equal(false);
      await expect(resolver.resolveDid(SLUG, fakeDid)).to.be.revertedWithCustomError(
        sys.didRegistry,
        "DIDNotFound"
      );
    });

    it("still resolves after the VDR is marked inactive (retiring doesn't break reads)", async () => {
      const { sys, resolver, orgId } = await fixture();
      await resolver.connect(sys.rootAdmin).setActive(SLUG, false);
      expect(await resolver.isActive(SLUG)).to.equal(false);
      expect((await resolver.resolveSchema(SLUG, schemaId)).issuerOrg).to.equal(orgId);
    });
  });

  describe("multi-VDR routing + admin", () => {
    it("routes each slug to its own address book", async () => {
      const { sys, book, resolver } = await fixture();
      const book2 = await deployAddressBook(sys);
      await resolver.connect(sys.rootAdmin).registerVdr(SLUG2, await book2.getAddress(), "Utopia", "");
      expect(await resolver.addressBookOf(SLUG)).to.equal(await book.getAddress());
      expect(await resolver.addressBookOf(SLUG2)).to.equal(await book2.getAddress());
      expect(await resolver.addressBookOf(SLUG)).to.not.equal(await resolver.addressBookOf(SLUG2));
      expect(await resolver.vdrCount()).to.equal(2);
    });

    it("governance can swap a VDR's address book and update metadata", async () => {
      const { sys, resolver } = await fixture();
      const book2 = await deployAddressBook(sys);
      await expect(resolver.connect(sys.rootAdmin).setAddressBook(SLUG, await book2.getAddress()))
        .to.emit(resolver, "VdrAddressBookUpdated");
      expect(await resolver.addressBookOf(SLUG)).to.equal(await book2.getAddress());
      await resolver.connect(sys.rootAdmin).setMetadata(SLUG, "Renamed", "ipfs://new");
      expect((await resolver.getVdr(SLUG)).name).to.equal("Renamed");
      await expect(resolver.connect(sys.other).setAddressBook(SLUG, await book2.getAddress())).to.be.reverted;
    });
  });
});
