import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { Signer } from "ethers";
import { KanonResolverRegistry, KanonVdrInfo } from "../../typechain-types";
import { deployMockOrgSource, deployVdrInfo, roleAddresses } from "./platformHelpers";

interface Fixture {
  resolver: KanonResolverRegistry;
  admin: Signer;
  registrar: Signer;
  upgrader: Signer;
  pauser: Signer;
  other: Signer;
  infoFor: (name: string) => Promise<KanonVdrInfo>;
}

async function fixture(): Promise<Fixture> {
  const [admin, registrar, upgrader, pauser, other] = await ethers.getSigners();
  const factory = await ethers.getContractFactory("KanonResolverRegistry");
  const resolver = (await upgrades.deployProxy(
    factory,
    [await admin.getAddress(), await registrar.getAddress(), await upgrader.getAddress(), await pauser.getAddress()],
    { kind: "uups" },
  )) as unknown as KanonResolverRegistry;
  await resolver.waitForDeployment();

  const roles = await roleAddresses({ admin, upgrader, config: admin, governance: admin, pauser });
  const infoFor = async (name: string): Promise<KanonVdrInfo> =>
    deployVdrInfo(name, roles, await (await deployMockOrgSource()).getAddress());

  return { resolver, admin, registrar, upgrader, pauser, other, infoFor };
}

describe("v2 KanonResolverRegistry", () => {
  describe("initialize", () => {
    it("rejects zero role holders", async () => {
      const [a] = await ethers.getSigners();
      const factory = await ethers.getContractFactory("KanonResolverRegistry");
      const addr = await a.getAddress();
      const z = ethers.ZeroAddress;
      for (const args of [
        [z, addr, addr, addr],
        [addr, z, addr, addr],
        [addr, addr, z, addr],
        [addr, addr, addr, z],
      ]) {
        await expect(upgrades.deployProxy(factory, args, { kind: "uups" })).to.be.revertedWithCustomError(
          factory,
          "ZeroRoleHolder",
        );
      }
    });

    it("grants roles, cannot be initialized twice, reports version", async () => {
      const { resolver, admin, registrar, upgrader, pauser } = await loadFixture(fixture);
      expect(await resolver.hasRole(await resolver.DEFAULT_ADMIN_ROLE(), admin)).to.equal(true);
      expect(await resolver.hasRole(await resolver.REGISTRAR_ROLE(), registrar)).to.equal(true);
      expect(await resolver.hasRole(await resolver.UPGRADER_ROLE(), upgrader)).to.equal(true);
      expect(await resolver.hasRole(await resolver.PAUSER_ROLE(), pauser)).to.equal(true);
      expect(await resolver.REGISTRAR_ROLE()).to.equal(ethers.id("kanon.v2.REGISTRAR_ROLE"));
      expect(await resolver.UPGRADER_ROLE()).to.equal(ethers.id("kanon.v2.UPGRADER_ROLE"));
      expect(await resolver.PAUSER_ROLE()).to.equal(ethers.id("kanon.v2.PAUSER_ROLE"));
      expect(await resolver.version()).to.equal("2.0.0");
      await expect(resolver.initialize(admin, admin, admin, admin)).to.be.revertedWithCustomError(
        resolver,
        "InvalidInitialization",
      );
    });
  });

  describe("name rule", () => {
    const valid = ["abc", "a12", "wyedu", "abcdefghijklmnop", "z99999999999999z"];
    const invalid = [
      "",
      "a",
      "ab",
      "abcdefghijklmnopq",
      "Abc",
      "abC",
      "WYEDU",
      "1abc",
      "9ab",
      "ab-c",
      "ab_c",
      "ab.c",
      "ab c",
      " abc",
      "abc ",
      "ab/c",
      "ab:c",
      "abcé",
      "ébc",
      "abc\u0000",
      "abc\u{1F600}",
    ];

    for (const name of valid) {
      it(`accepts ${JSON.stringify(name)} (${Buffer.byteLength(name)} bytes)`, async () => {
        const { resolver } = await loadFixture(fixture);
        expect(await resolver.isValidName(name)).to.equal(true);
      });
    }

    for (const name of invalid) {
      it(`rejects ${JSON.stringify(name)} (${Buffer.byteLength(name)} bytes)`, async () => {
        const { resolver, registrar, other } = await loadFixture(fixture);
        expect(await resolver.isValidName(name)).to.equal(false);
        await expect(resolver.connect(registrar).registerVdr(name, await other.getAddress(), ""))
          .to.be.revertedWithCustomError(resolver, "InvalidVdrName")
          .withArgs(name);
      });
    }

    it("rejects every reserved name", async () => {
      const { resolver, registrar, other } = await loadFixture(fixture);
      for (const name of ["org", "user", "kanon", "did", "schema", "creddef", "revreg"]) {
        expect(await resolver.isValidName(name)).to.equal(true);
        expect(await resolver.isReservedName(name)).to.equal(true);
        await expect(resolver.connect(registrar).registerVdr(name, await other.getAddress(), ""))
          .to.be.revertedWithCustomError(resolver, "ReservedVdrName")
          .withArgs(name);
      }
      expect(await resolver.isReservedName("orgs")).to.equal(false);
      expect(await resolver.isReservedName("wyedu")).to.equal(false);
    });
  });

  describe("registerVdr", () => {
    it("registers an active VDR and enumerates it", async () => {
      const { resolver, registrar, infoFor } = await loadFixture(fixture);
      const info = await infoFor("wyedu");
      const infoAddr = await info.getAddress();
      await expect(resolver.connect(registrar).registerVdr("wyedu", infoAddr, "https://meta.example/wyedu"))
        .to.emit(resolver, "VdrRegistered")
        .withArgs(ethers.id("wyedu"), "wyedu", infoAddr, "https://meta.example/wyedu");

      const vdr = await resolver.getVdr("wyedu");
      expect(vdr.info).to.equal(infoAddr);
      expect(vdr.active).to.equal(true);
      expect(vdr.registeredAt).to.be.greaterThan(0n);
      expect(vdr.changedAt).to.equal(vdr.registeredAt);
      expect(vdr.metadataURI).to.equal("https://meta.example/wyedu");
      expect(await resolver.exists("wyedu")).to.equal(true);
      expect(await resolver.isActive("wyedu")).to.equal(true);
      expect(await resolver.infoOf("wyedu")).to.equal(infoAddr);
      expect(await resolver.vdrCount()).to.equal(1n);
      expect(await resolver.nameAt(0)).to.equal("wyedu");
      await expect(resolver.nameAt(1)).to.be.revertedWithCustomError(resolver, "IndexOutOfRange").withArgs(1, 1);
    });

    it("rejects duplicates, so info is write-once", async () => {
      const { resolver, registrar, infoFor } = await loadFixture(fixture);
      await resolver.connect(registrar).registerVdr("wyedu", await infoFor("wyedu"), "");
      const second = await infoFor("wyedu");
      await expect(resolver.connect(registrar).registerVdr("wyedu", second, ""))
        .to.be.revertedWithCustomError(resolver, "VdrExists")
        .withArgs("wyedu");
      const fragments = resolver.interface.fragments
        .filter((f) => f.type === "function")
        .map((f) => (f as unknown as { name: string }).name);
      expect(fragments.filter((n) => /info/i.test(n))).to.deep.equal(["infoOf"]);
    });

    it("rejects zero info, info name mismatch and long metadata", async () => {
      const { resolver, registrar, infoFor } = await loadFixture(fixture);
      await expect(
        resolver.connect(registrar).registerVdr("wyedu", ethers.ZeroAddress, ""),
      ).to.be.revertedWithCustomError(resolver, "ZeroInfo");
      await expect(resolver.connect(registrar).registerVdr("wyedu", await infoFor("ncedu"), ""))
        .to.be.revertedWithCustomError(resolver, "InfoNameMismatch")
        .withArgs("wyedu", "ncedu");
      const info = await infoFor("wyedu");
      await expect(
        resolver.connect(registrar).registerVdr("wyedu", info, "x".repeat(513)),
      ).to.be.revertedWithCustomError(resolver, "InvalidMetadataURI");
      await resolver.connect(registrar).registerVdr("wyedu", info, "x".repeat(512));
    });

    it("refuses a second name for a contract another VDR claimed (SC-010)", async () => {
      const { resolver, registrar, admin, upgrader, pauser, infoFor } = await loadFixture(fixture);
      const roles = await roleAddresses({ admin, upgrader, config: admin, governance: admin, pauser });
      const org = await (await deployMockOrgSource()).getAddress();
      const wyedu = await deployVdrInfo("wyedu", roles, org);
      await resolver.connect(registrar).registerVdr("wyedu", wyedu, "");
      expect(await resolver.claimedBy(await wyedu.getAddress())).to.equal(ethers.id("wyedu"));
      expect(await resolver.claimedBy(org)).to.equal(ethers.id("wyedu"));

      const alias = await deployVdrInfo("nyedu", roles, org);
      await expect(resolver.connect(registrar).registerVdr("nyedu", alias, ""))
        .to.be.revertedWithCustomError(resolver, "ContractClaimed")
        .withArgs(org, ethers.id("wyedu"));

      const sameGov = await deployVdrInfo("ncedu", roles, await (await deployMockOrgSource()).getAddress());
      const g = await wyedu.governance();
      await sameGov.connect(admin).setGovernance({ governor: g.governor, timelock: g.timelock, membership: g.membership });
      await expect(resolver.connect(registrar).registerVdr("ncedu", sameGov, ""))
        .to.be.revertedWithCustomError(resolver, "ContractClaimed")
        .withArgs(g.governor, ethers.id("wyedu"));
      expect(await resolver.exists("nyedu")).to.equal(false);
      expect(await resolver.exists("ncedu")).to.equal(false);
      await resolver.connect(registrar).registerVdr("ncedu", await infoFor("ncedu"), "");
    });

    it("rejects an info address that is not a VDR info contract", async () => {
      const { resolver, registrar, other } = await loadFixture(fixture);
      await expect(resolver.connect(registrar).registerVdr("wyedu", await other.getAddress(), "")).to.be.reverted;
    });

    it("unknown names revert VdrNotFound", async () => {
      const { resolver, registrar } = await loadFixture(fixture);
      await expect(resolver.getVdr("nope")).to.be.revertedWithCustomError(resolver, "VdrNotFound").withArgs("nope");
      await expect(resolver.infoOf("nope")).to.be.revertedWithCustomError(resolver, "VdrNotFound");
      await expect(resolver.connect(registrar).setActive("nope", false)).to.be.revertedWithCustomError(
        resolver,
        "VdrNotFound",
      );
      await expect(resolver.connect(registrar).setMetadataURI("nope", "")).to.be.revertedWithCustomError(
        resolver,
        "VdrNotFound",
      );
      expect(await resolver.exists("nope")).to.equal(false);
      expect(await resolver.isActive("nope")).to.equal(false);
    });
  });

  describe("setActive and setMetadataURI", () => {
    it("registrar toggles active and updates metadata", async () => {
      const { resolver, registrar, infoFor } = await loadFixture(fixture);
      await resolver.connect(registrar).registerVdr("wyedu", await infoFor("wyedu"), "");
      await expect(resolver.connect(registrar).setActive("wyedu", false))
        .to.emit(resolver, "VdrActiveSet")
        .withArgs(ethers.id("wyedu"), "wyedu", false);
      expect(await resolver.isActive("wyedu")).to.equal(false);
      expect(await resolver.exists("wyedu")).to.equal(true);
      await resolver.connect(registrar).setActive("wyedu", true);
      expect(await resolver.isActive("wyedu")).to.equal(true);

      await expect(resolver.connect(registrar).setMetadataURI("wyedu", "ipfs://meta"))
        .to.emit(resolver, "VdrMetadataSet")
        .withArgs(ethers.id("wyedu"), "wyedu", "ipfs://meta");
      const vdr = await resolver.getVdr("wyedu");
      expect(vdr.metadataURI).to.equal("ipfs://meta");
      expect(vdr.changedAt).to.be.greaterThan(vdr.registeredAt);
      await expect(
        resolver.connect(registrar).setMetadataURI("wyedu", "x".repeat(513)),
      ).to.be.revertedWithCustomError(resolver, "InvalidMetadataURI");
    });
  });

  describe("roles", () => {
    it("only REGISTRAR_ROLE writes, admin alone is not enough", async () => {
      const { resolver, admin, registrar, other, infoFor } = await loadFixture(fixture);
      const info = await infoFor("wyedu");
      for (const caller of [admin, other]) {
        await expect(resolver.connect(caller).registerVdr("wyedu", info, ""))
          .to.be.revertedWithCustomError(resolver, "AccessControlUnauthorizedAccount")
          .withArgs(await caller.getAddress(), await resolver.REGISTRAR_ROLE());
      }
      await resolver.connect(registrar).registerVdr("wyedu", info, "");
      await expect(resolver.connect(other).setActive("wyedu", false)).to.be.revertedWithCustomError(
        resolver,
        "AccessControlUnauthorizedAccount",
      );
      await expect(resolver.connect(other).setMetadataURI("wyedu", "")).to.be.revertedWithCustomError(
        resolver,
        "AccessControlUnauthorizedAccount",
      );
    });
  });

  describe("pause", () => {
    it("pauser blocks writes, views keep working", async () => {
      const { resolver, registrar, pauser, other, infoFor } = await loadFixture(fixture);
      await resolver.connect(registrar).registerVdr("wyedu", await infoFor("wyedu"), "");
      await expect(resolver.connect(other).pause()).to.be.revertedWithCustomError(
        resolver,
        "AccessControlUnauthorizedAccount",
      );
      await resolver.connect(pauser).pause();
      const info = await infoFor("ncedu");
      await expect(resolver.connect(registrar).registerVdr("ncedu", info, "")).to.be.revertedWithCustomError(
        resolver,
        "EnforcedPause",
      );
      await expect(resolver.connect(registrar).setActive("wyedu", false)).to.be.revertedWithCustomError(
        resolver,
        "EnforcedPause",
      );
      await expect(resolver.connect(registrar).setMetadataURI("wyedu", "")).to.be.revertedWithCustomError(
        resolver,
        "EnforcedPause",
      );
      expect(await resolver.isActive("wyedu")).to.equal(true);
      await expect(resolver.connect(other).unpause()).to.be.revertedWithCustomError(
        resolver,
        "AccessControlUnauthorizedAccount",
      );
      await resolver.connect(pauser).unpause();
      await resolver.connect(registrar).registerVdr("ncedu", info, "");
    });
  });

  describe("upgrade", () => {
    it("only UPGRADER_ROLE upgrades and state survives", async () => {
      const { resolver, registrar, upgrader, other, infoFor } = await loadFixture(fixture);
      const info = await infoFor("wyedu");
      await resolver.connect(registrar).registerVdr("wyedu", info, "meta");
      const proxy = await resolver.getAddress();
      const before = await upgrades.erc1967.getImplementationAddress(proxy);

      const factory = await ethers.getContractFactory("KanonResolverRegistry");
      const impl = (await upgrades.prepareUpgrade(proxy, factory, {
        kind: "uups",
        redeployImplementation: "always",
      })) as string;
      await expect(resolver.connect(other).upgradeToAndCall(impl, "0x")).to.be.revertedWithCustomError(
        resolver,
        "AccessControlUnauthorizedAccount",
      );
      await resolver.connect(upgrader).upgradeToAndCall(impl, "0x");

      expect(await upgrades.erc1967.getImplementationAddress(proxy)).to.equal(impl);
      expect(impl).to.not.equal(before);
      expect(await resolver.infoOf("wyedu")).to.equal(await info.getAddress());
      expect((await resolver.getVdr("wyedu")).metadataURI).to.equal("meta");
      expect(await resolver.vdrCount()).to.equal(1n);
    });
  });
});
