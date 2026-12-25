import { expect } from "chai";
import { ethers } from "hardhat";
import { ContractTransactionResponse, Interface } from "ethers";
import { loadFixture } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";

import {
  ALL_CAPS,
  Registries,
  Status,
  addMember,
  addressWord,
  deployRegistries,
  erc7201Slot,
  expectPauseRoles,
  expectUpgradeOnlyByUpgrader,
  fragment,
  registerOrg,
  skipUnderCoverage,
  slotOffset,
  storageAt,
  unpause,
  uuidV4,
  rolesArg,
} from "./helpers";
import before from "./vectors/did-registry-before-also-known-as.json";
import { IKanonDidRegistry, KanonDidRegistry } from "../../typechain-types";

type Doc = IKanonDidRegistry.DidDocumentStruct;

const VmType = { Ed25519: 0, Secp256k1: 1, Bls12381G2: 2, JsonWebKey: 3, Multikey: 4 } as const;

function vm(name: string, size = 32, vmType: number = VmType.Ed25519): IKanonDidRegistry.VerificationMethodStruct {
  return { id: fragment(name), vmType, publicKey: "0x" + "ab".repeat(size) };
}

function svc(name: string, serviceType = "DIDCommMessaging", endpoint = "https://agent.example/didcomm") {
  return { id: fragment(name), serviceType, endpoint };
}

function validDoc(): Doc {
  return {
    verificationMethods: [vm("key-1"), vm("key-2")],
    authentication: [fragment("key-1")],
    assertionMethod: [fragment("key-1")],
    keyAgreement: [fragment("key-2")],
    capabilityInvocation: [],
    capabilityDelegation: [],
    services: [svc("didcomm")],
  };
}

function largestDoc(seed: string): Doc {
  const vms = Array.from({ length: 16 }, (_, i) => vm(`${seed}${i}`, 4096, VmType.Multikey));
  const ids = vms.map((m) => m.id);
  return {
    verificationMethods: vms,
    authentication: ids,
    assertionMethod: ids,
    keyAgreement: ids,
    capabilityInvocation: ids,
    capabilityDelegation: ids,
    services: Array.from({ length: 16 }, (_, i) => svc(`${seed}s${i}`, "t".repeat(64), "e".repeat(512))),
  };
}

describe("KanonDidRegistry", function () {
  let reg: Registries;
  let admin: HardhatEthersSigner;
  let member: HardhatEthersSigner;
  let orgId: string;

  async function setup(): Promise<Registries> {
    return deployRegistries();
  }

  beforeEach(async function () {
    reg = await loadFixture(setup);
    [admin, member] = reg.others;
    orgId = await registerOrg(reg, admin);
    await addMember(reg, admin, orgId, member);
  });

  describe("registerDid", function () {
    it("stores the document as PENDING while didApprovalRequired is on", async function () {
      const { dids } = reg;
      expect(await dids.didApprovalRequired()).to.equal(true);
      await expect(dids.connect(admin).registerDid(orgId, validDoc()))
        .to.emit(dids, "DidRegistered")
        .withArgs(orgId, Status.PENDING);
      const rec = await dids.getDid(orgId);
      expect(rec.status).to.equal(Status.PENDING);
      expect(rec.doc.verificationMethods.length).to.equal(2);
      expect(rec.doc.verificationMethods[1].id).to.equal(fragment("key-2"));
      expect(rec.doc.keyAgreement).to.deep.equal([fragment("key-2")]);
      expect(rec.doc.services[0].endpoint).to.equal("https://agent.example/didcomm");
      expect(rec.createdAt).to.equal(rec.updatedAt);
      expect(await dids.exists(orgId)).to.equal(true);
      expect(await dids.stateOf(orgId)).to.deep.equal([BigInt(Status.PENDING), BigInt(Status.APPROVED)]);
    });

    it("stores the document as APPROVED once governance turns didApprovalRequired off", async function () {
      const { dids, roles, others } = reg;
      await expect(dids.connect(roles.governance).setDidApprovalRequired(false))
        .to.emit(dids, "DidApprovalRequiredSet")
        .withArgs(false);
      expect(await dids.didApprovalRequired()).to.equal(false);
      await expect(dids.connect(admin).registerDid(orgId, validDoc()))
        .to.emit(dids, "DidRegistered")
        .withArgs(orgId, Status.APPROVED);
      expect((await dids.getDid(orgId)).status).to.equal(Status.APPROVED);

      await dids.connect(roles.governance).setDidApprovalRequired(true);
      const second = await registerOrg(reg, others[5]);
      await expect(dids.connect(others[5]).registerDid(second, validDoc()))
        .to.emit(dids, "DidRegistered")
        .withArgs(second, Status.PENDING);
      expect((await dids.getDid(second)).status).to.equal(Status.PENDING);
    });

    it("didApprovalRequired is GOVERNANCE_ROLE only", async function () {
      const { dids, roles } = reg;
      for (const caller of [admin, roles.admin, roles.config]) {
        await expect(dids.connect(caller).setDidApprovalRequired(false))
          .to.be.revertedWithCustomError(dids, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, await dids.GOVERNANCE_ROLE());
      }
      expect(await dids.didApprovalRequired()).to.equal(true);
    });

    it("is org admin only", async function () {
      const { dids, roles, others } = reg;
      for (const caller of [member, roles.governance, others[5]]) {
        await expect(dids.connect(caller).registerDid(orgId, validDoc()))
          .to.be.revertedWithCustomError(dids, "NotOrgAdmin")
          .withArgs(orgId, caller.address);
      }
    });

    it("needs an APPROVED org with canRegisterDid", async function () {
      const { dids, orgs, roles, others } = reg;
      const pending = await registerOrg(reg, others[5], ALL_CAPS, Status.PENDING);
      await expect(dids.connect(others[5]).registerDid(pending, validDoc()))
        .to.be.revertedWithCustomError(dids, "OrgNotApproved")
        .withArgs(pending);
      await orgs.connect(roles.governance).setOrgStatus(orgId, Status.SUSPENDED);
      await expect(dids.connect(admin).registerDid(orgId, validDoc())).to.be.revertedWithCustomError(dids, "OrgNotApproved");
      const noCap = await registerOrg(reg, others[6], { ...ALL_CAPS, canRegisterDid: false });
      await expect(dids.connect(others[6]).registerDid(noCap, validDoc()))
        .to.be.revertedWithCustomError(dids, "MissingCapability")
        .withArgs(noCap);
    });

    it("allows one DID per org", async function () {
      const { dids } = reg;
      await dids.connect(admin).registerDid(orgId, validDoc());
      await expect(dids.connect(admin).registerDid(orgId, validDoc()))
        .to.be.revertedWithCustomError(dids, "DidExists")
        .withArgs(orgId);
    });

    it("registering a largest document fits the 80M gas budget", async function () {
      skipUnderCoverage(this);
      const receipt = await (await reg.dids.connect(admin).registerDid(orgId, largestDoc("a"), { gasLimit: 100_000_000n })).wait();
      expect(receipt!.gasUsed).to.be.lessThan(80_000_000n);
      if (process.env.KANON_GAS_LOG) console.log(`      register largest: ${receipt!.gasUsed}`);
      expect((await reg.dids.getDid(orgId)).doc.services[15].id).to.equal(fragment("as15"));
    });
  });

  describe("document validation", function () {
    async function expectInvalid(doc: Doc, error: string, args?: unknown[]): Promise<void> {
      const tx = reg.dids.connect(admin).registerDid(orgId, doc);
      if (args) await expect(tx).to.be.revertedWithCustomError(reg.dids, error).withArgs(...args);
      else await expect(tx).to.be.revertedWithCustomError(reg.dids, error);
    }

    it("verification methods: 1..16, non-zero unique ids, key present and at most 4096 bytes", async function () {
      await expectInvalid({ ...validDoc(), verificationMethods: [], authentication: [], assertionMethod: [], keyAgreement: [] }, "EmptyVerificationMethods");
      const seventeen = Array.from({ length: 17 }, (_, i) => vm(`k${i}`));
      await expectInvalid({ ...validDoc(), verificationMethods: seventeen }, "TooManyEntries");
      await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2"), { ...vm("x"), id: ethers.ZeroHash }] }, "EmptyFragment");
      await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2"), vm("key-1")] }, "DuplicateFragment", [fragment("key-1")]);
      for (const vmType of Object.values(VmType)) {
        await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2", 0, vmType)] }, "EmptyField");
      }
      await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2", 4097, VmType.Multikey)] }, "FieldTooLarge");
      await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2", 4097, VmType.JsonWebKey)] }, "FieldTooLarge");

      const sixteen = Array.from({ length: 16 }, (_, i) => vm(i === 0 ? "key-1" : i === 1 ? "key-2" : `k${i}`));
      sixteen[2] = vm("k2", 4096, VmType.Multikey);
      sixteen[3] = vm("k3", 4096, VmType.JsonWebKey);
      await reg.dids.connect(admin).registerDid(orgId, { ...validDoc(), verificationMethods: sixteen });
    });

    it("relationships: at most 16, every entry is a known fragment", async function () {
      const relationships = ["authentication", "assertionMethod", "keyAgreement", "capabilityInvocation", "capabilityDelegation"] as const;
      for (const rel of relationships) {
        await expectInvalid({ ...validDoc(), [rel]: [fragment("key-3")] }, "UnknownVerificationMethod", [fragment("key-3")]);
        await expectInvalid({ ...validDoc(), [rel]: Array(17).fill(fragment("key-1")) }, "TooManyEntries");
        await expectInvalid({ ...validDoc(), [rel]: [fragment("key-1"), fragment("key-2"), fragment("key-1")] }, "DuplicateFragment", [
          fragment("key-1"),
        ]);
      }
      const sixteen = Array.from({ length: 16 }, (_, i) => vm(`k${i}`));
      await reg.dids.connect(admin).registerDid(orgId, {
        ...validDoc(),
        verificationMethods: sixteen,
        authentication: [],
        assertionMethod: [],
        keyAgreement: [],
        capabilityDelegation: sixteen.map((m) => m.id),
      });
    });

    it("services: at most 16, non-zero unique ids, type 1..64, endpoint 1..512", async function () {
      await expectInvalid({ ...validDoc(), services: Array.from({ length: 17 }, (_, i) => svc(`s${i}`)) }, "TooManyEntries");
      await expectInvalid({ ...validDoc(), services: [{ ...svc("a"), id: ethers.ZeroHash }] }, "EmptyFragment");
      await expectInvalid({ ...validDoc(), services: [svc("a"), svc("a")] }, "DuplicateFragment", [fragment("a")]);
      await expectInvalid({ ...validDoc(), services: [svc("a", "")] }, "EmptyField");
      await expectInvalid({ ...validDoc(), services: [svc("a", "t".repeat(65))] }, "FieldTooLarge");
      await expectInvalid({ ...validDoc(), services: [svc("a", "t", "")] }, "EmptyField");
      await expectInvalid({ ...validDoc(), services: [svc("a", "t", "e".repeat(513))] }, "FieldTooLarge");

      const services = Array.from({ length: 16 }, (_, i) => svc(`s${i}`, "t".repeat(64), "e".repeat(512)));
      await reg.dids.connect(admin).registerDid(orgId, { ...validDoc(), services });
    });

    it("a service id may not equal a verification method fragment", async function () {
      await expectInvalid({ ...validDoc(), services: [svc("didcomm"), svc("key-2")] }, "DuplicateFragment", [fragment("key-2")]);
    });

    it("fragments follow the shared grammar [A-Za-z0-9._-]{1,32}, right padded with zeros", async function () {
      const bad = [
        "0x" + "00".repeat(31) + "01",
        "0x61" + "00".repeat(30) + "62",
        "0x" + "6b65792031".padEnd(64, "0"),
        "0x" + "6b65792f31".padEnd(64, "0"),
        "0x" + "6b6579c3a9".padEnd(64, "0"),
        "0x" + "6b65792331".padEnd(64, "0"),
      ];
      for (const id of bad) {
        await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2"), { ...vm("x"), id }] }, "InvalidFragment", [id]);
        await expectInvalid({ ...validDoc(), services: [{ ...svc("a"), id }] }, "InvalidFragment", [id]);
      }
      const longest = "0x" + Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef").toString("hex");
      const good = [fragment("Key_1.v2"), fragment("0"), fragment("x.y-z_9"), longest];
      await reg.dids.connect(admin).registerDid(orgId, {
        ...validDoc(),
        verificationMethods: [vm("key-1"), vm("key-2"), ...good.map((id) => ({ ...vm("x"), id }))],
      });
    });

    it("fixed size key types need their exact key length", async function () {
      const cases: [number, number[], number][] = [
        [VmType.Ed25519, [31, 33], 32],
        [VmType.Secp256k1, [32, 34], 33],
        [VmType.Bls12381G2, [95, 97], 96],
      ];
      for (const [vmType, wrong, right] of cases) {
        for (const size of wrong) {
          await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2"), vm("k", size, vmType)] }, "InvalidPublicKey");
        }
        if (vmType === VmType.Secp256k1) {
          await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2"), vm("k", right, vmType)] }, "InvalidPublicKey");
        }
      }
      const secp = (prefix: string): IKanonDidRegistry.VerificationMethodStruct => ({
        id: fragment("secp"),
        vmType: VmType.Secp256k1,
        publicKey: prefix + "ab".repeat(32),
      });
      await expectInvalid({ ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2"), secp("0x04")] }, "InvalidPublicKey");
      await reg.dids.connect(admin).registerDid(orgId, {
        ...validDoc(),
        verificationMethods: [vm("key-1"), vm("key-2"), secp("0x02"), vm("bls", 96, VmType.Bls12381G2), vm("mk", 1, VmType.Multikey)],
      });
      await reg.dids.connect(admin).updateDid(orgId, {
        ...validDoc(),
        verificationMethods: [vm("key-1"), vm("key-2"), secp("0x03")],
      });
    });
  });

  describe("updateDid", function () {
    beforeEach(async function () {
      await reg.dids.connect(admin).registerDid(orgId, validDoc());
    });

    it("replaces the whole document", async function () {
      const { dids } = reg;
      const doc: Doc = {
        verificationMethods: [vm("key-9")],
        authentication: [fragment("key-9")],
        assertionMethod: [],
        keyAgreement: [],
        capabilityInvocation: [],
        capabilityDelegation: [],
        services: [],
      };
      await expect(dids.connect(admin).updateDid(orgId, doc)).to.emit(dids, "DidUpdated").withArgs(orgId);
      const rec = await dids.getDid(orgId);
      expect(rec.doc.verificationMethods.length).to.equal(1);
      expect(rec.doc.verificationMethods[0].id).to.equal(fragment("key-9"));
      expect(rec.doc.assertionMethod.length).to.equal(0);
      expect(rec.doc.services.length).to.equal(0);
    });

    it("rotates to ML-DSA-87, ML-DSA-65 and ML-KEM-768 keys as Multikey and JsonWebKey", async function () {
      const { dids } = reg;
      const multikey = (name: string, keyBytes: number): IKanonDidRegistry.VerificationMethodStruct => ({
        id: fragment(name),
        vmType: VmType.Multikey,
        publicKey: ethers.hexlify(ethers.toUtf8Bytes("z" + ethers.encodeBase58(ethers.concat(["0x1212", ethers.randomBytes(keyBytes)])))),
      });
      const jwk = (name: string, keyBytes: number): IKanonDidRegistry.VerificationMethodStruct => ({
        id: fragment(name),
        vmType: VmType.JsonWebKey,
        publicKey: ethers.hexlify(ethers.toUtf8Bytes(JSON.stringify({ kty: "AKP", alg: "ML-DSA-87", pub: ethers.encodeBase64(ethers.randomBytes(keyBytes)) }))),
      });
      const keys = [multikey("mldsa87", 2592), jwk("mldsa87-jwk", 2592), multikey("mldsa65", 1952), multikey("mlkem768", 1184)];
      for (const k of keys) expect(ethers.getBytes(k.publicKey).length).to.be.greaterThan(1024).and.at.most(4096);
      const doc: Doc = {
        verificationMethods: keys,
        authentication: [fragment("mldsa87")],
        assertionMethod: [fragment("mldsa65")],
        keyAgreement: [fragment("mlkem768")],
        capabilityInvocation: [],
        capabilityDelegation: [],
        services: [],
      };
      await dids.connect(admin).updateDid(orgId, doc);
      expect((await dids.getDid(orgId)).doc.verificationMethods.map((m) => m.publicKey)).to.deep.equal(keys.map((k) => k.publicKey));
    });

    it("rotating to a largest document, then to another, each fits the 80M gas budget", async function () {
      skipUnderCoverage(this);
      const { dids } = reg;
      const first = await (await dids.connect(admin).updateDid(orgId, largestDoc("a"), { gasLimit: 100_000_000n })).wait();
      const second = await (await dids.connect(admin).updateDid(orgId, largestDoc("b"), { gasLimit: 100_000_000n })).wait();
      for (const r of [first, second]) expect(r!.gasUsed).to.be.lessThan(80_000_000n);
      if (process.env.KANON_GAS_LOG) console.log(`      rotate to largest: ${first!.gasUsed}, largest to largest: ${second!.gasUsed}`);
      expect((await dids.getDid(orgId)).doc.verificationMethods[15].id).to.equal(fragment("b15"));
    });

    it("is org admin only", async function () {
      const { dids } = reg;
      await expect(dids.connect(member).updateDid(orgId, validDoc()))
        .to.be.revertedWithCustomError(dids, "NotOrgAdmin")
        .withArgs(orgId, member.address);
    });

    it("works while the DID is PENDING or APPROVED, for key rotation", async function () {
      const { dids, roles } = reg;
      expect((await dids.getDid(orgId)).status).to.equal(Status.PENDING);
      await expect(dids.connect(admin).updateDid(orgId, validDoc())).to.emit(dids, "DidUpdated").withArgs(orgId);
      await dids.connect(roles.governance).setDidStatus(orgId, Status.APPROVED);
      await expect(dids.connect(admin).updateDid(orgId, validDoc())).to.emit(dids, "DidUpdated").withArgs(orgId);
    });

    it("works while the org is SUSPENDED, so a replaced admin rotates keys before reinstatement", async function () {
      const { dids, orgs, roles } = reg;
      await dids.connect(roles.governance).setDidStatus(orgId, Status.APPROVED);
      await orgs.connect(roles.governance).setOrgStatus(orgId, Status.SUSPENDED);
      await orgs.connect(roles.governance).replaceAdmin(orgId, member.address);
      await expect(dids.connect(admin).updateDid(orgId, validDoc()))
        .to.be.revertedWithCustomError(dids, "NotOrgAdmin")
        .withArgs(orgId, admin.address);
      await expect(dids.connect(member).updateDid(orgId, validDoc())).to.emit(dids, "DidUpdated").withArgs(orgId);
      expect(await dids.stateOf(orgId)).to.deep.equal([BigInt(Status.APPROVED), BigInt(Status.SUSPENDED)]);
    });

    it("needs an APPROVED or SUSPENDED org and a PENDING or APPROVED DID", async function () {
      const { dids, orgs, roles, others } = reg;
      for (const status of [Status.ARCHIVED, Status.REVOKED]) {
        const closed = await registerOrg(reg, others[6 + status]);
        await dids.connect(others[6 + status]).registerDid(closed, validDoc());
        await orgs.connect(roles.governance).setOrgStatus(closed, status);
        await expect(dids.connect(others[6 + status]).updateDid(closed, validDoc()))
          .to.be.revertedWithCustomError(dids, "OrgNotApproved")
          .withArgs(closed);
      }
      const gov = dids.connect(roles.governance);
      await gov.setDidStatus(orgId, Status.APPROVED);
      for (const status of [Status.SUSPENDED, Status.ARCHIVED, Status.REVOKED]) {
        await gov.setDidStatus(orgId, status);
        await expect(dids.connect(admin).updateDid(orgId, validDoc()))
          .to.be.revertedWithCustomError(dids, "DidNotActive")
          .withArgs(orgId);
        if (status === Status.SUSPENDED) await gov.setDidStatus(orgId, Status.APPROVED);
      }
      const noDid = await registerOrg(reg, others[5]);
      await expect(dids.connect(others[5]).updateDid(noDid, validDoc()))
        .to.be.revertedWithCustomError(dids, "DidNotFound")
        .withArgs(noDid);
    });

    it("validates the new document", async function () {
      await expect(reg.dids.connect(admin).updateDid(orgId, { ...validDoc(), authentication: [fragment("nope")] }))
        .to.be.revertedWithCustomError(reg.dids, "UnknownVerificationMethod");
    });
  });

  describe("setAlsoKnownAs", function () {
    const WEB = "did:web:district.example";
    const URIS = [WEB, "https://district.example"];

    beforeEach(async function () {
      await reg.dids.connect(admin).registerDid(orgId, validDoc());
    });

    it("replaces the whole list, and an empty list clears it", async function () {
      const { dids } = reg;
      expect(await dids.alsoKnownAsOf(orgId)).to.deep.equal([]);
      for (const uris of [URIS, ["did:web:other.example"], [...URIS, "urn:x:1"], []]) {
        await dids.connect(admin).setAlsoKnownAs(orgId, uris);
        expect(await dids.alsoKnownAsOf(orgId)).to.deep.equal(uris);
      }
    });

    it("is a new version: updatedAt, versionOf, one DidDocumentSet with the stored document, then AlsoKnownAsSet", async function () {
      const { dids } = reg;
      const event = dids.interface.getEvent("DidDocumentSet");
      const encode = (doc: unknown): string => ethers.AbiCoder.defaultAbiCoder().encode([event.inputs[3]], [doc]);
      const before = await dids.getDid(orgId);
      const { changed } = await dids.versionOf(orgId);
      const receipt = (await (await dids.connect(admin).setAlsoKnownAs(orgId, URIS)).wait())!;
      const logs = receipt.logs.map((log) => dids.interface.parseLog(log)!);
      expect(logs.map((l) => l.name)).to.deep.equal(["DidDocumentSet", "AlsoKnownAsSet"]);
      expect(logs[0].args.slice(0, 3)).to.deep.equal([orgId, 2n, changed]);
      expect(encode(logs[0].args.doc)).to.equal(encode(validDoc()));
      expect(logs[1].args.toArray(true)).to.deep.equal([orgId, 2n, URIS]);
      expect(await dids.versionOf(orgId)).to.deep.equal([2n, BigInt(receipt.blockNumber)]);

      const after = await dids.getDid(orgId);
      expect(encode(after.doc)).to.equal(encode(before.doc));
      expect([after.status, after.createdAt]).to.deep.equal([before.status, before.createdAt]);
      expect(after.updatedAt).to.equal(BigInt((await receipt.getBlock()).timestamp)).and.greaterThan(before.updatedAt);
    });

    it("updateDid and setDidStatus leave the list alone, and logs give the list of every version", async function () {
      const { dids, roles } = reg;
      const signer = dids.connect(admin);
      await signer.setAlsoKnownAs(orgId, URIS);
      await signer.updateDid(orgId, { ...validDoc(), services: [] });
      await dids.connect(roles.governance).setDidStatus(orgId, Status.APPROVED);
      expect(await dids.alsoKnownAsOf(orgId)).to.deep.equal(URIS);
      await signer.setAlsoKnownAs(orgId, [WEB]);
      await signer.setAlsoKnownAs(orgId, []);

      let { latestVersion: version, changed: block } = await dids.versionOf(orgId);
      const sets = new Map<bigint, string[]>();
      const versions: bigint[] = [];
      while (block !== 0n) {
        const at = Number(block);
        const docs = await dids.queryFilter(dids.filters.DidDocumentSet(orgId), at, at);
        const lists = await dids.queryFilter(dids.filters.AlsoKnownAsSet(orgId), at, at);
        const list = lists.find((l) => l.args.version === version);
        if (list !== undefined) sets.set(version, [...list.args.uris]);
        versions.unshift(version);
        [version, block] = [version - 1n, docs.find((l) => l.args.version === version)!.args.previousChange];
      }
      let current: string[] = [];
      const history = versions.map((v) => (current = sets.get(v) ?? current));
      expect(versions).to.deep.equal([1n, 2n, 3n, 4n, 5n]);
      expect(history).to.deep.equal([[], URIS, URIS, [WEB], []]);
    });

    it("takes at most 16 distinct entries of 1 to 512 bytes", async function () {
      const { dids } = reg;
      const signer = dids.connect(admin);
      const sixteen = Array.from({ length: 16 }, (_, i) => `urn:${i}:`.padEnd(512, "x"));
      await expect(signer.setAlsoKnownAs(orgId, [...sixteen, WEB])).to.be.revertedWithCustomError(dids, "TooManyEntries");
      await expect(signer.setAlsoKnownAs(orgId, [WEB, ""])).to.be.revertedWithCustomError(dids, "EmptyField");
      await expect(signer.setAlsoKnownAs(orgId, [WEB, "u".repeat(513)])).to.be.revertedWithCustomError(dids, "FieldTooLarge");
      await expect(signer.setAlsoKnownAs(orgId, [WEB, "urn:x:1", WEB]))
        .to.be.revertedWithCustomError(dids, "DuplicateAlsoKnownAs")
        .withArgs(WEB);
      expect(await dids.versionOf(orgId).then((v) => v.latestVersion)).to.equal(1n);
      await signer.setAlsoKnownAs(orgId, sixteen);
      expect(await dids.alsoKnownAsOf(orgId)).to.deep.equal(sixteen);
    });

    it("a shorter list leaves nothing of the longer one in storage", async function () {
      const { dids } = reg;
      const hash = (types: string[], values: (string | bigint)[]): bigint =>
        BigInt(ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(types, values)));
      const field = BigInt(erc7201Slot("kanon.v2.KanonDidRegistry")) + 5n;
      const list = hash(["uint256"], [hash(["bytes16", "uint256"], [orgId, field])]);
      const used = async (): Promise<number> => {
        const slots = Array.from({ length: 16 }, (_, i) => list + BigInt(i)).flatMap((s) => [
          s,
          ...Array.from({ length: 16 }, (_, j) => hash(["uint256"], [s]) + BigInt(j)),
        ]);
        const words = await Promise.all(slots.map((s) => storageAt(dids, ethers.toBeHex(s, 32))));
        return words.filter((w) => BigInt(w) !== 0n).length;
      };
      const longest = Array.from({ length: 16 }, (_, i) => `urn:${i}:`.padEnd(512, "x"));
      for (const [uris, left] of [[["urn:a"], 1], [[], 0]] as const) {
        await dids.connect(admin).setAlsoKnownAs(orgId, longest);
        expect(await used()).to.equal(16 * 17);
        await dids.connect(admin).setAlsoKnownAs(orgId, [...uris]);
        expect(await used()).to.equal(left);
      }
    });

    it("the largest list on a largest document fits the 80M gas budget", async function () {
      skipUnderCoverage(this);
      const { dids } = reg;
      await dids.connect(admin).updateDid(orgId, largestDoc("a"), { gasLimit: 100_000_000n });
      const list = Array.from({ length: 16 }, (_, i) => `urn:${i}:`.padEnd(512, "x"));
      const receipt = (await (await dids.connect(admin).setAlsoKnownAs(orgId, list, { gasLimit: 100_000_000n })).wait())!;
      expect(receipt.gasUsed).to.be.lessThan(80_000_000n);
      if (process.env.KANON_GAS_LOG) console.log(`      largest alsoKnownAs: ${receipt.gasUsed}`);
    });

    it("is org admin only", async function () {
      const { dids, roles } = reg;
      for (const caller of [member, roles.governance]) {
        await expect(dids.connect(caller).setAlsoKnownAs(orgId, URIS))
          .to.be.revertedWithCustomError(dids, "NotOrgAdmin")
          .withArgs(orgId, caller.address);
      }
    });

    it("needs an APPROVED or SUSPENDED org and a PENDING or APPROVED DID, like updateDid", async function () {
      const { dids, orgs, roles, others } = reg;
      const signer = dids.connect(admin);
      const gov = dids.connect(roles.governance);
      await signer.setAlsoKnownAs(orgId, URIS);
      await gov.setDidStatus(orgId, Status.APPROVED);
      await signer.setAlsoKnownAs(orgId, [WEB]);
      for (const status of [Status.SUSPENDED, Status.ARCHIVED, Status.REVOKED]) {
        await gov.setDidStatus(orgId, status);
        await expect(signer.setAlsoKnownAs(orgId, [])).to.be.revertedWithCustomError(dids, "DidNotActive").withArgs(orgId);
        if (status === Status.SUSPENDED) await gov.setDidStatus(orgId, Status.APPROVED);
      }
      expect(await dids.alsoKnownAsOf(orgId)).to.deep.equal([WEB]);

      const other = await registerOrg(reg, others[5]);
      const otherAdmin = dids.connect(others[5]);
      await expect(otherAdmin.setAlsoKnownAs(other, URIS)).to.be.revertedWithCustomError(dids, "DidNotFound").withArgs(other);
      expect(await dids.alsoKnownAsOf(other)).to.deep.equal([]);
      await otherAdmin.registerDid(other, validDoc());
      await orgs.connect(roles.governance).setOrgStatus(other, Status.SUSPENDED);
      await otherAdmin.setAlsoKnownAs(other, URIS);
      await orgs.connect(roles.governance).setOrgStatus(other, Status.REVOKED);
      await expect(otherAdmin.setAlsoKnownAs(other, [])).to.be.revertedWithCustomError(dids, "OrgNotApproved").withArgs(other);
    });
  });

  describe("document history", function () {
    it("DidDocumentSet carries each full document and its version, and previousChange chains back to registerDid", async function () {
      const { dids, roles } = reg;
      const event = dids.interface.getEvent("DidDocumentSet");
      const coder = ethers.AbiCoder.defaultAbiCoder();
      const docs: Doc[] = [
        validDoc(),
        { ...validDoc(), verificationMethods: [vm("key-1"), vm("key-2"), vm("pq", 2592, VmType.Multikey)], assertionMethod: [fragment("pq")] },
        { ...validDoc(), services: [svc("didcomm"), svc("web", "LinkedDomains", "https://district.example")] },
      ];
      expect(await dids.versionOf(orgId)).to.deep.equal([0n, 0n]);
      const blocks: bigint[] = [];
      for (const [i, doc] of docs.entries()) {
        const tx = i === 0 ? dids.connect(admin).registerDid(orgId, doc) : dids.connect(admin).updateDid(orgId, doc);
        const receipt = (await (await tx).wait())!;
        const logs = receipt.logs.filter((log) => log.topics[0] === event.topicHash).map((log) => dids.interface.parseLog(log)!);
        expect(logs.length).to.equal(1);
        const { args } = logs[0];
        expect(args.orgId).to.equal(orgId);
        expect(args.version).to.equal(BigInt(i + 1));
        expect(args.previousChange).to.equal(i === 0 ? 0n : blocks[i - 1]);
        expect(coder.encode([event.inputs[3]], [args.doc])).to.equal(coder.encode([event.inputs[3]], [doc]));
        blocks.push(BigInt(receipt.blockNumber));
        expect(await dids.versionOf(orgId)).to.deep.equal([BigInt(i + 1), blocks[i]]);
        if (i === 0) {
          await expect(dids.connect(roles.governance).setDidStatus(orgId, Status.APPROVED)).to.not.emit(dids, "DidDocumentSet");
          expect(await dids.versionOf(orgId)).to.deep.equal([1n, blocks[0]]);
        }
      }

      let { latestVersion: version, changed: block } = await dids.versionOf(orgId);
      const walked: Doc[] = [];
      while (block !== 0n) {
        const logs = await dids.queryFilter(dids.filters.DidDocumentSet(orgId), Number(block), Number(block));
        const log = logs.find((l) => l.args.version === version)!;
        walked.unshift(log.args.doc);
        [version, block] = [version - 1n, log.args.previousChange];
      }
      expect(walked.map((d) => coder.encode([event.inputs[3]], [d]))).to.deep.equal(docs.map((d) => coder.encode([event.inputs[3]], [d])));
    });

    it("one block can hold several DidDocumentSet, and the walk picks each by version", async function () {
      const { dids } = reg;
      const docs: Doc[] = [validDoc(), { ...validDoc(), services: [] }, { ...validDoc(), keyAgreement: [] }];
      const signer = dids.connect(admin);
      const gas = { gasLimit: 5_000_000n };
      const sent: ContractTransactionResponse[] = [];
      await ethers.provider.send("evm_setAutomine", [false]);
      try {
        sent.push(await signer.registerDid(orgId, docs[0], gas));
        for (const doc of docs.slice(1)) sent.push(await signer.updateDid(orgId, doc, gas));
        await ethers.provider.send("evm_mine", []);
      } finally {
        await ethers.provider.send("evm_setAutomine", [true]);
      }
      const receipts = await Promise.all(sent.map(async (tx) => (await tx.wait())!));
      const head = BigInt(receipts[0].blockNumber);
      expect(receipts.map((r) => BigInt(r.blockNumber))).to.deep.equal([head, head, head]);
      expect(await dids.versionOf(orgId)).to.deep.equal([3n, head]);

      let { latestVersion: version, changed: block } = await dids.versionOf(orgId);
      const walked: [bigint, bigint][] = [];
      while (block !== 0n) {
        const logs = await dids.queryFilter(dids.filters.DidDocumentSet(orgId), Number(block), Number(block));
        expect(logs.length).to.equal(3);
        const log = logs.find((l) => l.args.version === version)!;
        walked.push([log.args.version, log.args.previousChange]);
        [version, block] = [version - 1n, log.args.previousChange];
      }
      expect(walked).to.deep.equal([
        [3n, head],
        [2n, head],
        [1n, 0n],
      ]);
    });
  });

  describe("status", function () {
    it("the org admin has no deactivateDid, only governance changes status", async function () {
      const { dids } = reg;
      expect((dids.interface as Interface).getFunction("deactivateDid")).to.equal(null);
      await dids.connect(admin).registerDid(orgId, validDoc());
      for (const to of [Status.APPROVED, Status.ARCHIVED, Status.REVOKED]) {
        await expect(dids.connect(admin).setDidStatus(orgId, to)).to.be.revertedWithCustomError(
          dids,
          "AccessControlUnauthorizedAccount",
        );
      }
      expect((await dids.getDid(orgId)).status).to.equal(Status.PENDING);
    });

    it("setDidStatus is GOVERNANCE_ROLE and follows the table", async function () {
      const { dids, roles } = reg;
      await expect(dids.connect(roles.governance).setDidStatus(orgId, Status.SUSPENDED)).to.be.revertedWithCustomError(
        dids,
        "DidNotFound",
      );
      await dids.connect(admin).registerDid(orgId, validDoc());
      await expect(dids.connect(admin).setDidStatus(orgId, Status.APPROVED)).to.be.revertedWithCustomError(
        dids,
        "AccessControlUnauthorizedAccount",
      );
      const gov = dids.connect(roles.governance);
      await expect(gov.setDidStatus(orgId, Status.SUSPENDED))
        .to.be.revertedWithCustomError(dids, "InvalidTransition")
        .withArgs(Status.PENDING, Status.SUSPENDED);
      await expect(gov.setDidStatus(orgId, Status.APPROVED))
        .to.emit(dids, "DidStatusChanged")
        .withArgs(orgId, Status.PENDING, Status.APPROVED, true);
      await expect(gov.setDidStatus(orgId, Status.SUSPENDED))
        .to.emit(dids, "DidStatusChanged")
        .withArgs(orgId, Status.APPROVED, Status.SUSPENDED, true);
      await expect(gov.setDidStatus(orgId, Status.PENDING))
        .to.be.revertedWithCustomError(dids, "InvalidTransition")
        .withArgs(Status.SUSPENDED, Status.PENDING);
      await gov.setDidStatus(orgId, Status.APPROVED);
      await gov.setDidStatus(orgId, Status.ARCHIVED);
      await expect(gov.setDidStatus(orgId, Status.APPROVED))
        .to.be.revertedWithCustomError(dids, "InvalidTransition")
        .withArgs(Status.ARCHIVED, Status.APPROVED);
    });

    it("SCH-007: the governance org DID can be suspended and approved again but never REVOKED or ARCHIVED", async function () {
      const { dids, roles, governanceOrgId } = reg;
      const gov = dids.connect(roles.governance);
      await gov.registerDid(governanceOrgId, validDoc());
      await gov.setDidStatus(governanceOrgId, Status.APPROVED);
      for (const to of [Status.REVOKED, Status.ARCHIVED]) {
        await expect(gov.setDidStatus(governanceOrgId, to))
          .to.be.revertedWithCustomError(dids, "GovernanceOrgNotClosable")
          .withArgs(governanceOrgId);
      }
      await gov.setDidStatus(governanceOrgId, Status.SUSPENDED);
      for (const to of [Status.REVOKED, Status.ARCHIVED]) {
        await expect(gov.setDidStatus(governanceOrgId, to)).to.be.revertedWithCustomError(dids, "GovernanceOrgNotClosable");
      }
      await expect(gov.setDidStatus(governanceOrgId, Status.APPROVED))
        .to.emit(dids, "DidStatusChanged")
        .withArgs(governanceOrgId, Status.SUSPENDED, Status.APPROVED, true);
      await expect(gov.updateDid(governanceOrgId, validDoc())).to.emit(dids, "DidUpdated").withArgs(governanceOrgId);

      await dids.connect(admin).registerDid(orgId, validDoc());
      await gov.setDidStatus(orgId, Status.APPROVED);
      await expect(gov.setDidStatus(orgId, Status.REVOKED))
        .to.emit(dids, "DidStatusChanged")
        .withArgs(orgId, Status.APPROVED, Status.REVOKED, true);
    });

    it("governance can't revoke a PENDING DID, the org fixes it with updateDid and governance approves", async function () {
      const { dids, roles } = reg;
      const gov = dids.connect(roles.governance);
      await dids.connect(admin).registerDid(orgId, validDoc());
      await expect(gov.setDidStatus(orgId, Status.REVOKED))
        .to.be.revertedWithCustomError(dids, "InvalidTransition")
        .withArgs(Status.PENDING, Status.REVOKED);
      await expect(dids.connect(admin).updateDid(orgId, validDoc())).to.emit(dids, "DidUpdated").withArgs(orgId);
      await expect(gov.setDidStatus(orgId, Status.APPROVED))
        .to.emit(dids, "DidStatusChanged")
        .withArgs(orgId, Status.PENDING, Status.APPROVED, true);
    });

    it("governance can revoke an ARCHIVED DID", async function () {
      const { dids, roles, others } = reg;
      const gov = dids.connect(roles.governance);

      const other = await registerOrg(reg, others[5]);
      await dids.connect(others[5]).registerDid(other, validDoc());
      await gov.setDidStatus(other, Status.APPROVED);
      await gov.setDidStatus(other, Status.ARCHIVED);
      await expect(gov.setDidStatus(other, Status.REVOKED))
        .to.emit(dids, "DidStatusChanged")
        .withArgs(other, Status.ARCHIVED, Status.REVOKED, true);
    });

    it("stateOf reports NONE for a missing DID with the org status", async function () {
      const { dids, orgs, roles } = reg;
      await orgs.connect(roles.governance).setOrgStatus(orgId, Status.SUSPENDED);
      expect(await dids.stateOf(orgId)).to.deep.equal([BigInt(Status.NONE), BigInt(Status.SUSPENDED)]);
      expect(await dids.stateOf(uuidV4())).to.deep.equal([BigInt(Status.NONE), BigInt(Status.NONE)]);
      await expect(dids.getDid(orgId)).to.be.revertedWithCustomError(dids, "DidNotFound").withArgs(orgId);
      expect(await dids.exists(orgId)).to.equal(false);
    });

    it("a new admin controls the DID and the old one does not", async function () {
      const { dids, orgs } = reg;
      await dids.connect(admin).registerDid(orgId, validDoc());
      await orgs.connect(admin).transferAdmin(orgId, member.address);
      await orgs.connect(member).acceptAdmin(orgId);
      await expect(dids.connect(admin).updateDid(orgId, validDoc())).to.be.revertedWithCustomError(dids, "NotOrgAdmin");
      await dids.connect(member).updateDid(orgId, validDoc());
    });
  });

  describe("pause", function () {
    it("blocks every write", async function () {
      const { dids, roles, others } = reg;
      await dids.connect(admin).registerDid(orgId, validDoc());
      await expectPauseRoles(dids, roles, others[5]);
      const calls = [
        () => dids.connect(admin).registerDid(orgId, validDoc()),
        () => dids.connect(admin).updateDid(orgId, validDoc()),
        () => dids.connect(admin).setAlsoKnownAs(orgId, []),
        () => dids.connect(roles.governance).setDidStatus(orgId, Status.APPROVED),
        () => dids.connect(roles.governance).setDidApprovalRequired(false),
      ];
      for (const call of calls) await expect(call()).to.be.revertedWithCustomError(dids, "EnforcedPause");
      await unpause(dids, roles);
      await dids.connect(admin).updateDid(orgId, validDoc());
    });
  });

  describe("upgrades and storage", function () {
    it("only UPGRADER_ROLE upgrades", async function () {
      await reg.dids.connect(admin).registerDid(orgId, validDoc());
      await expectUpgradeOnlyByUpgrader("KanonDidRegistry", reg.dids, reg.roles, reg.others[5]);
      expect((await reg.dids.getDid(orgId)).status).to.equal(Status.PENDING);
      expect(await reg.dids.didApprovalRequired()).to.equal(true);
    });

    it("uses the ERC-7201 slot", async function () {
      const slot = erc7201Slot("kanon.v2.KanonDidRegistry");
      expect(slot).to.equal("0x19f1caba4fb405c99cf28ac98695af6a6db8e13e2373ab361ce68179cba3d000");
      expect(await storageAt(reg.dids, slot)).to.equal(addressWord(await reg.orgs.getAddress()));
      expect(BigInt(await storageAt(reg.dids, slotOffset(slot, 2)))).to.equal(1n);
    });

    it("keeps each DidStorage field at its documented offset", async function () {
      const slot = erc7201Slot("kanon.v2.KanonDidRegistry");
      const at = (offset: number): string =>
        ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes16", "uint256"], [orgId, BigInt(slot) + BigInt(offset)]));
      const receipt = (await (await reg.dids.connect(admin).registerDid(orgId, validDoc())).wait())!;
      expect(BigInt(await storageAt(reg.dids, at(1)))).to.equal(2n);
      expect(BigInt(await storageAt(reg.dids, at(3)))).to.equal(1n);
      expect(BigInt(await storageAt(reg.dids, at(4)))).to.equal(BigInt(receipt.blockNumber));
      await reg.dids.connect(admin).setAlsoKnownAs(orgId, ["urn:a:1", "urn:a:2", "urn:a:3"]);
      expect(BigInt(await storageAt(reg.dids, at(5)))).to.equal(3n);
    });

    it("an in place upgrade from the build before setAlsoKnownAs keeps every DID, and the setter then works", async function () {
      const { orgs, roles, others } = reg;
      const [deployer] = await ethers.getSigners();
      const factory = await ethers.getContractFactory("KanonDidRegistry");
      const old = await new ethers.ContractFactory(factory.interface, before.bytecode, deployer).deploy();
      const init = factory.interface.encodeFunctionData("initialize", [rolesArg(roles), await orgs.getAddress()]);
      const proxy = await ethers.deployContract("ERC1967Proxy", [await old.getAddress(), init]);
      const dids = (await ethers.getContractAt("KanonDidRegistry", await proxy.getAddress())) as unknown as KanonDidRegistry;
      const gov = dids.connect(roles.governance);

      const pending = await registerOrg(reg, others[5]);
      const revoked = await registerOrg(reg, others[6]);
      const absent = uuidV4();
      await dids.connect(admin).registerDid(orgId, validDoc());
      await dids.connect(admin).updateDid(orgId, { ...validDoc(), services: [svc("web", "LinkedDomains", "https://district.example")] });
      await gov.setDidStatus(orgId, Status.APPROVED);
      await dids.connect(others[5]).registerDid(pending, validDoc());
      await dids.connect(others[6]).registerDid(revoked, validDoc());
      await gov.setDidStatus(revoked, Status.APPROVED);
      await gov.setDidStatus(revoked, Status.REVOKED);

      const calls = [
        ...[orgId, pending, revoked].map((id) => dids.interface.encodeFunctionData("getDid", [id])),
        ...[orgId, pending, revoked, absent].flatMap((id) => [
          dids.interface.encodeFunctionData("exists", [id]),
          dids.interface.encodeFunctionData("versionOf", [id]),
          dids.interface.encodeFunctionData("stateOf", [id]),
        ]),
        dids.interface.encodeFunctionData("didApprovalRequired"),
        dids.interface.encodeFunctionData("dependencies"),
        dids.interface.encodeFunctionData("version"),
      ];
      const to = await dids.getAddress();
      const read = (): Promise<string[]> => Promise.all(calls.map((data) => ethers.provider.call({ to, data })));
      const snapshot = await read();
      expect(dids.interface.decodeFunctionResult("getDid", snapshot[0])[0].status).to.equal(BigInt(Status.APPROVED));
      await expect(dids.alsoKnownAsOf(orgId)).to.be.revertedWithoutReason();

      const next = await factory.deploy();
      await dids.connect(roles.upgrader).upgradeToAndCall(await next.getAddress(), "0x");
      expect(await read()).to.deep.equal(snapshot);
      for (const id of [orgId, pending, revoked, absent]) expect(await dids.alsoKnownAsOf(id)).to.deep.equal([]);

      await dids.connect(admin).setAlsoKnownAs(orgId, ["did:web:district.example"]);
      expect(await dids.alsoKnownAsOf(orgId)).to.deep.equal(["did:web:district.example"]);
      expect((await dids.versionOf(orgId)).latestVersion).to.equal(3n);
      await dids.connect(others[5]).updateDid(pending, validDoc());
      expect((await dids.versionOf(pending)).latestVersion).to.equal(2n);
      await expect(dids.connect(others[6]).setAlsoKnownAs(revoked, [])).to.be.revertedWithCustomError(dids, "DidNotActive");
    });

    it("keeps every selector and event topic of the build before setAlsoKnownAs", async function () {
      const { interface: abi } = reg.dids;
      const selectors = {
        registerDid: "0x34abe521", updateDid: "0x4608a998", getDid: "0x359698fe", exists: "0x3ee2bdaf", versionOf: "0xc0b901aa", stateOf: "0x3538c57e", setDidStatus: "0x2e225159",
      } as const;
      for (const [name, selector] of Object.entries(selectors)) expect(abi.getFunction(name as keyof typeof selectors).selector).to.equal(selector);
      expect(abi.getEvent("DidDocumentSet").topicHash).to.equal("0xf2ca7248f171aa47393f58d37e099977ea67f72764a2e371fee5014086ba4f0c");
    });
  });
});
