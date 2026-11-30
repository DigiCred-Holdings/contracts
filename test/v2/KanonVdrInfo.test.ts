import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { Signer } from "ethers";
import { KanonVdrInfo } from "../../typechain-types";
import { GOVERNANCE_ORG_ID, deployMockOrgSource, deployVdrInfo, roleAddresses } from "./platformHelpers";

interface KanonVdrInfoRegistries {
  orgRegistry: string;
  didRegistry: string;
  schemaRegistry: string;
  credDefRegistry: string;
  revocationRegistry: string;
}

interface Fixture {
  info: KanonVdrInfo;
  admin: Signer;
  upgrader: Signer;
  config: Signer;
  governance: Signer;
  pauser: Signer;
  other: Signer;
  orgSource: string;
  roles: Awaited<ReturnType<typeof roleAddresses>>;
}

function addr(): string {
  return ethers.Wallet.createRandom().address;
}

function registries(orgRegistry: string): KanonVdrInfoRegistries {
  return {
    orgRegistry,
    didRegistry: addr(),
    schemaRegistry: addr(),
    credDefRegistry: addr(),
    revocationRegistry: addr(),
  };
}

async function fixture(): Promise<Fixture> {
  const [admin, upgrader, config, governance, pauser, other] = await ethers.getSigners();
  const roles = await roleAddresses({ admin, upgrader, config, governance, pauser });
  const orgSource = await (await deployMockOrgSource()).getAddress();
  const info = await deployVdrInfo("wyedu", roles, orgSource, "https://gov.example/wyedu");
  return { info, admin, upgrader, config, governance, pauser, other, orgSource, roles };
}

describe("v2 KanonVdrInfo", () => {
  it("initializes name, registries, governance and endpoint", async () => {
    const { info, orgSource, roles } = await loadFixture(fixture);
    expect(await info.vdrName()).to.equal("wyedu");
    expect((await info.registries()).orgRegistry).to.equal(orgSource);
    expect(await info.governanceEndpoint()).to.equal("https://gov.example/wyedu");
    expect(await info.governanceOrgId()).to.equal(GOVERNANCE_ORG_ID);
    expect(await info.version()).to.equal("2.0.0");
    expect(await info.hasRole(await info.CONFIG_ROLE(), roles.config)).to.equal(true);
    expect(await info.hasRole(await info.GOVERNANCE_ROLE(), roles.governance)).to.equal(true);
  });

  it("rejects invalid names with the resolver rule", async () => {
    const { roles, orgSource } = await loadFixture(fixture);
    const factory = await ethers.getContractFactory("KanonVdrInfo");
    for (const name of ["ab", "Wyedu", "1abc", "abcdefghijklmnopq", "wy-edu", "wyédu"]) {
      await expect(deployVdrInfo(name, roles, orgSource))
        .to.be.revertedWithCustomError(factory, "InvalidVdrName")
        .withArgs(name);
    }
  });

  it("rejects zero addresses at initialize with the field name", async () => {
    const { roles, orgSource } = await loadFixture(fixture);
    const factory = await ethers.getContractFactory("KanonVdrInfo");
    await expect(deployVdrInfo("wyedu", roles, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(factory, "ZeroAddress")
      .withArgs("orgRegistry");
    await expect(
      upgrades.deployProxy(
        factory,
        [
          roles,
          "wyedu",
          registries(orgSource),
          { governor: addr(), timelock: ethers.ZeroAddress, membership: addr() },
          "https://gov.example",
        ],
        { kind: "uups" },
      ),
    )
      .to.be.revertedWithCustomError(factory, "ZeroAddress")
      .withArgs("timelock");
    await expect(
      upgrades.deployProxy(
        factory,
        [
          { ...roles, governance: ethers.ZeroAddress },
          "wyedu",
          registries(orgSource),
          { governor: addr(), timelock: addr(), membership: addr() },
          "x",
        ],
        { kind: "uups" },
      ),
    ).to.be.revertedWithCustomError(factory, "ZeroRoleHolder");
  });

  describe("setRegistries", () => {
    it("CONFIG_ROLE only, every address non-zero", async () => {
      const { info, config, other, orgSource } = await loadFixture(fixture);
      const next = registries(orgSource);
      await expect(info.connect(other).setRegistries(next)).to.be.revertedWithCustomError(
        info,
        "AccessControlUnauthorizedAccount",
      );
      for (const field of Object.keys(next) as (keyof KanonVdrInfoRegistries)[]) {
        await expect(info.connect(config).setRegistries({ ...next, [field]: ethers.ZeroAddress }))
          .to.be.revertedWithCustomError(info, "ZeroAddress")
          .withArgs(field);
      }
      await expect(info.connect(config).setRegistries(next)).to.emit(info, "RegistriesSet");
      expect((await info.registries()).revocationRegistry).to.equal(next.revocationRegistry);
    });
  });

  describe("setGovernance", () => {
    it("CONFIG_ROLE only, every address non-zero", async () => {
      const { info, config, governance } = await loadFixture(fixture);
      const next = { governor: addr(), timelock: addr(), membership: addr() };
      await expect(info.connect(governance).setGovernance(next)).to.be.revertedWithCustomError(
        info,
        "AccessControlUnauthorizedAccount",
      );
      for (const field of ["governor", "timelock", "membership"] as const) {
        await expect(info.connect(config).setGovernance({ ...next, [field]: ethers.ZeroAddress }))
          .to.be.revertedWithCustomError(info, "ZeroAddress")
          .withArgs(field);
      }
      await expect(info.connect(config).setGovernance(next)).to.emit(info, "GovernanceSet");
      expect((await info.governance()).membership).to.equal(next.membership);
    });
  });

  describe("setGovernanceEndpoint", () => {
    it("GOVERNANCE_ROLE only, 1 to 512 bytes", async () => {
      const { info, config, governance } = await loadFixture(fixture);
      await expect(info.connect(config).setGovernanceEndpoint("https://x")).to.be.revertedWithCustomError(
        info,
        "AccessControlUnauthorizedAccount",
      );
      await expect(info.connect(governance).setGovernanceEndpoint("")).to.be.revertedWithCustomError(
        info,
        "InvalidEndpoint",
      );
      await expect(info.connect(governance).setGovernanceEndpoint("x".repeat(513))).to.be.revertedWithCustomError(
        info,
        "InvalidEndpoint",
      );
      await expect(info.connect(governance).setGovernanceEndpoint("x".repeat(512)))
        .to.emit(info, "GovernanceEndpointSet")
        .withArgs("x".repeat(512));
      await info.connect(governance).setGovernanceEndpoint("y");
      expect(await info.governanceEndpoint()).to.equal("y");
    });

    it("is blocked while paused, config writes are not", async () => {
      const { info, config, governance, pauser, orgSource } = await loadFixture(fixture);
      await info.connect(pauser).pause();
      await expect(info.connect(governance).setGovernanceEndpoint("https://x")).to.be.revertedWithCustomError(
        info,
        "EnforcedPause",
      );
      await info.connect(config).setRegistries(registries(orgSource));
      await info.connect(pauser).unpause();
      await info.connect(governance).setGovernanceEndpoint("https://x");
    });
  });

  it("governanceOrgId follows the org registry", async () => {
    const { info, config } = await loadFixture(fixture);
    const other = await ethers.deployContract("MockGovernanceOrgSource", ["0x11111111111141118111111111111111"]);
    await info.connect(config).setRegistries(registries(await other.getAddress()));
    expect(await info.governanceOrgId()).to.equal("0x11111111111141118111111111111111");
  });

  it("only UPGRADER_ROLE upgrades", async () => {
    const { info, upgrader, admin } = await loadFixture(fixture);
    const proxy = await info.getAddress();
    const factory = await ethers.getContractFactory("KanonVdrInfo");
    const impl = (await upgrades.prepareUpgrade(proxy, factory, {
      kind: "uups",
      redeployImplementation: "always",
    })) as string;
    await expect(info.connect(admin).upgradeToAndCall(impl, "0x")).to.be.revertedWithCustomError(
      info,
      "AccessControlUnauthorizedAccount",
    );
    await info.connect(upgrader).upgradeToAndCall(impl, "0x");
    expect(await upgrades.erc1967.getImplementationAddress(proxy)).to.equal(impl);
    expect(await info.vdrName()).to.equal("wyedu");
  });
});
