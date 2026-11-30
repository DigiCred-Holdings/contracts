import { expect } from "chai";
import { ethers, upgrades } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { BaseContract } from "ethers";
import { Registries, RolesArg, deployRegistries, rolesArg, uuidV4 } from "./helpers";
import { deployMockOrgSource, deployVdrInfo, roleAddresses } from "./platformHelpers";

type Initializable = BaseContract & { initialize: (...args: unknown[]) => Promise<unknown> };

describe("v2 initializers", () => {
  function reinitCases(reg: Registries): [string, BaseContract, unknown[]][] {
    const r = rolesArg(reg.roles);
    const filler = ethers.Wallet.createRandom().address;
    return [
      ["KanonOrgRegistry", reg.orgs, [r, uuidV4(), "Again"]],
      ["KanonDidRegistry", reg.dids, [r, filler]],
      ["KanonSchemaRegistry", reg.schemas, [r, filler]],
      ["KanonCredDefRegistry", reg.credDefs, [r, filler, filler, filler]],
      ["KanonRevocationRegistry", reg.revocations, [r, filler, filler, filler, filler, filler, 60]],
    ];
  }

  it("rejects a second initialize on every registry proxy", async () => {
    const reg = await loadFixture(deployRegistries);
    for (const [name, target, args] of reinitCases(reg)) {
      const proxy = (await ethers.getContractAt(name, await target.getAddress())) as unknown as Initializable;
      await expect(proxy.initialize(...args), name).to.be.revertedWithCustomError(proxy, "InvalidInitialization");
    }
  });

  it("rejects initialize on a bare implementation", async () => {
    const reg = await loadFixture(deployRegistries);
    for (const [name, , args] of reinitCases(reg)) {
      const impl = (await ethers.deployContract(name)) as unknown as Initializable;
      await expect(impl.initialize(...args), name).to.be.revertedWithCustomError(impl, "InvalidInitialization");
    }
  });

  it("rejects a second initialize on KanonVdrInfo", async () => {
    const [a] = await ethers.getSigners();
    const roles = await roleAddresses({ admin: a, upgrader: a, config: a, governance: a, pauser: a });
    const mock = await deployMockOrgSource();
    const info = await deployVdrInfo("wyedu", roles, await mock.getAddress());
    const filler = ethers.Wallet.createRandom().address;
    await expect(
      info.initialize(
        roles,
        "wyedu",
        {
          orgRegistry: filler,
          didRegistry: filler,
          schemaRegistry: filler,
          credDefRegistry: filler,
          revocationRegistry: filler,
        },
        { governor: filler, timelock: filler, membership: filler },
        "https://gov.example/vdr",
      ),
    ).to.be.revertedWithCustomError(info, "InvalidInitialization");
  });

  it("rejects a zero holder for each KanonRegistryBase role", async () => {
    const reg = await loadFixture(deployRegistries);
    const full = rolesArg(reg.roles);
    const factory = await ethers.getContractFactory("KanonDidRegistry");
    for (const field of Object.keys(full) as (keyof RolesArg)[]) {
      const roles: RolesArg = { ...full, [field]: ethers.ZeroAddress };
      await expect(
        upgrades.deployProxy(factory, [roles, await reg.orgs.getAddress()], { kind: "uups" }),
        field,
      ).to.be.revertedWithCustomError(factory, "ZeroRoleHolder");
    }
  });

  it("the DID, schema and cred def registries reject a zero dependency", async () => {
    const reg = await loadFixture(deployRegistries);
    const r = rolesArg(reg.roles);
    const orgs = await reg.orgs.getAddress();
    for (const name of ["KanonDidRegistry", "KanonSchemaRegistry"]) {
      const factory = await ethers.getContractFactory(name);
      await expect(upgrades.deployProxy(factory, [r, ethers.ZeroAddress], { kind: "uups" }), name).to.be.revertedWithCustomError(
        factory,
        "ZeroAddress",
      );
    }
    const factory = await ethers.getContractFactory("KanonCredDefRegistry");
    const deps = [orgs, await reg.schemas.getAddress(), await reg.dids.getAddress()];
    for (let i = 0; i < deps.length; i++) {
      const args = [...deps];
      args[i] = ethers.ZeroAddress;
      await expect(upgrades.deployProxy(factory, [r, ...args], { kind: "uups" }), `dep ${i}`).to.be.revertedWithCustomError(
        factory,
        "ZeroAddress",
      );
    }
  });

  it("every registry reports the dependencies it was initialized with", async () => {
    const reg = await loadFixture(deployRegistries);
    const [orgs, dids, schemas, credDefs, hasher] = await Promise.all(
      [reg.orgs, reg.dids, reg.schemas, reg.credDefs, reg.hasher].map((c) => c.getAddress()),
    );
    expect(await reg.dids.dependencies()).to.equal(orgs);
    expect(await reg.schemas.dependencies()).to.equal(orgs);
    expect(await reg.credDefs.dependencies()).to.deep.equal([orgs, schemas, dids]);
    expect(await reg.revocations.dependencies()).to.deep.equal([orgs, dids, credDefs, hasher]);
  });

  it("KanonRevocationRegistry rejects zero dependencies and a grace period over 600", async () => {
    const reg = await loadFixture(deployRegistries);
    const factory = await ethers.getContractFactory("KanonRevocationRegistry");
    const deps = [
      await reg.orgs.getAddress(),
      await reg.dids.getAddress(),
      await reg.credDefs.getAddress(),
      await reg.hasher.getAddress(),
      await reg.verifier.getAddress(),
    ];
    const r = rolesArg(reg.roles);
    for (let i = 0; i < deps.length; i++) {
      const args = [...deps];
      args[i] = ethers.ZeroAddress;
      await expect(upgrades.deployProxy(factory, [r, ...args, 60], { kind: "uups" }), `dep ${i}`).to.be.revertedWithCustomError(
        factory,
        "ZeroAddress",
      );
    }
    await expect(upgrades.deployProxy(factory, [r, ...deps, 601], { kind: "uups" }))
      .to.be.revertedWithCustomError(factory, "InvalidGraceSeconds")
      .withArgs(601);
    const ok = await upgrades.deployProxy(factory, [r, ...deps, 600], { kind: "uups" });
    expect(await ok.getFunction("graceSeconds")()).to.equal(600n);
  });
});
