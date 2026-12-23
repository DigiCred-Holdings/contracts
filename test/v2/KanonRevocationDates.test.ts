/// <reference path="../../circom/v2/zk.d.ts" />
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import * as snarkjs from "snarkjs";

import { BUILD, MANIFEST, Manifest, Vectors, presentationInput, sha256File, solidityCallData } from "../../circom/v2/tools";
import { IKanonRevocationRegistry } from "../../typechain-types";
import { ALL_CAPS, GRACE_SECONDS, Registries, Status, deployRegistries, registerApprovedDid, uuidV4 } from "./helpers";
import { LIVE, NOW, PoseidonTree, poseidon3, vectors } from "./revocationTree";

type Proof = IKanonRevocationRegistry.NonRevocationProofStruct;

const OK = 0n;
const ROOT_NOT_ACCEPTED = 4n;
const PROOF_INVALID = 6n;
const INVALID_AS_OF = 7n;
const HOLDER = vectors.presentation.leafIndex;

/// Real proofs against the real verifier. Needs the untracked dev zkey, so it skips where build.sh did not run.
describe("KNR-2 dates with real proofs", function () {
  this.timeout(600_000);
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest;
  const zkey = join(BUILD, manifest.files.zkey);
  const wasm = join(BUILD, manifest.files.wasm);

  let r: Registries["revocations"];
  let admin: HardhatEthersSigner;
  let tree: PoseidonTree;
  const org = vectors.ids.issuerOrgId;
  const credDefId = vectors.ids.credDefUuid;
  const leaves = vectors.holders.map((h) => BigInt(h.leaf));

  async function world(): Promise<{ r: Registries["revocations"]; admin: HardhatEthersSigner }> {
    const reg = await deployRegistries();
    const revocations = reg.revocations;
    const real = await ethers.deployContract("KanonNrVerifierV2");
    await revocations.connect(reg.roles.config).setVerifier(3, await real.getAddress());
    await revocations.connect(reg.roles.config).setActiveCircuit(3);
    const signer = reg.others[0];
    await reg.orgs.connect(reg.roles.governance).registerOrg(org, signer.address, "Vector Org", ALL_CAPS, Status.APPROVED);
    await registerApprovedDid(reg, signer, org);
    const schemaId = uuidV4();
    await reg.schemas.connect(signer).registerOrgSchema(org, schemaId, "Vector", "1.0", vectors.slots.attrNames);
    await reg.credDefs.connect(signer).registerCredDef(org, credDefId, org, schemaId, "t", "0x01", vectors.ids.revRegUuid);
    return { r: revocations, admin: signer };
  }

  before(function () {
    if (!existsSync(zkey) || sha256File(zkey) !== manifest.zkeySha256) this.skip();
  });

  beforeEach(async function () {
    ({ r, admin } = await loadFixture(world));
    tree = new PoseidonTree(await poseidon3());
  });

  async function now(): Promise<number> {
    return (await ethers.provider.getBlock("latest"))!.timestamp;
  }

  async function insert(batch: bigint[]): Promise<bigint> {
    await r.connect(admin).insertLeaves(org, credDefId, batch);
    const at = await now();
    for (const leaf of batch) tree.insert(tree.entries.size, leaf, at);
    return BigInt(at);
  }

  async function revoke(index: number): Promise<bigint> {
    await r.connect(admin).revoke(org, credDefId, [index]);
    const at = await now();
    tree.revoke(index, at);
    return BigInt(at);
  }

  interface Opening {
    root: bigint;
    pathElements: bigint[];
    issuedAt: bigint;
    revokedAt: bigint;
  }

  function opening(): Opening {
    const { issuedAt, revokedAt } = tree.entries.get(HOLDER)!;
    return { root: tree.root(), pathElements: tree.path(HOLDER), issuedAt, revokedAt };
  }

  async function prove(asOf: bigint, from: Opening = opening()): Promise<Proof> {
    const input = { ...presentationInput(vectors as unknown as Vectors), ...from, asOf };
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, wasm, zkey);
    const sol = await solidityCallData(proof, publicSignals);
    const [root, , nonce, revealDigest, presentationTag, tagSalt] = sol.pub.map(BigInt);
    return { proof: sol.proof.map(BigInt), root, nonce, revealDigest, presentationTag, tagSalt };
  }

  const cannotProve = (asOf: bigint, from?: Opening): Promise<void> =>
    expect(prove(asOf, from)).to.be.rejectedWith("Assert Failed") as unknown as Promise<void>;
  const checkNow = (p: Proof): Promise<bigint> => r.verifyNonRevocation(org, credDefId, p);
  const checkAt = (asOf: bigint, p: Proof): Promise<bigint> => r.verifyNonRevocationAt(org, credDefId, asOf, p);

  it("a live holder proves now and any past moment since the issue", async function () {
    await insert(leaves.slice(0, HOLDER));
    await time.increase(1000);
    const issuedAt = await insert([leaves[HOLDER]]);
    await time.increase(1000);
    expect(await checkNow(await prove(NOW))).to.equal(OK);
    expect(await checkAt(issuedAt, await prove(issuedAt))).to.equal(OK);
    expect(await checkAt(issuedAt + 500n, await prove(issuedAt + 500n))).to.equal(OK);
    await cannotProve(issuedAt - 1n);
  });

  it("a revoked holder proves the moments before the revoke, and nothing from the revoke on", async function () {
    await insert(leaves.slice(0, HOLDER));
    const issuedAt = await insert([leaves[HOLDER]]);
    await time.increase(1000);
    const before = opening();
    const oldNow = await prove(NOW);
    const revokedAt = await revoke(HOLDER);
    await time.increase(5000);
    await insert([leaves[HOLDER] + 1n]);
    await revoke(0);
    await time.increase(5000);

    const asOf = issuedAt + 500n;
    const past = await prove(asOf);
    expect(await checkAt(asOf, past)).to.equal(OK);
    expect(await checkAt(revokedAt - 1n, await prove(revokedAt - 1n))).to.equal(OK);
    expect(await checkAt(asOf + 1n, past)).to.equal(PROOF_INVALID);
    expect(await checkNow(past)).to.equal(PROOF_INVALID);
    expect(await checkNow(oldNow)).to.equal(ROOT_NOT_ACCEPTED);
    for (const t of [issuedAt - 1n, revokedAt, revokedAt + 10n, NOW]) await cannotProve(t);
    await cannotProve(NOW, { ...opening(), revokedAt: LIVE });
    expect(await checkAt(revokedAt, await prove(revokedAt, before))).to.equal(ROOT_NOT_ACCEPTED);
    expect(await checkAt(asOf, await prove(asOf, before))).to.equal(ROOT_NOT_ACCEPTED);
    for (const t of [0n, NOW, LIVE, BigInt(await now()) + 100n]) expect(await checkAt(t, past)).to.equal(INVALID_AS_OF);
  });

  it("inside the grace an old proof still passes for now but never for a moment after the revoke", async function () {
    await insert(leaves);
    await time.increase(100);
    const before = opening();
    const oldNow = await prove(NOW);
    const revokedAt = await revoke(HOLDER);
    await time.increase(20);
    expect(await checkNow(oldNow)).to.equal(OK);
    expect(await checkAt(revokedAt - 1n, await prove(revokedAt - 1n, before))).to.equal(OK);
    expect(await checkAt(revokedAt, await prove(revokedAt, before))).to.equal(ROOT_NOT_ACCEPTED);
    expect(await checkAt(revokedAt + 5n, await prove(revokedAt + 5n, before))).to.equal(ROOT_NOT_ACCEPTED);
    await time.increase(GRACE_SECONDS);
    expect(await checkNow(oldNow)).to.equal(ROOT_NOT_ACCEPTED);
  });
});
