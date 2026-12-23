import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { randomBytes } from "crypto";
import { expect } from "chai";
import { ethers, network, upgrades } from "hardhat";
import { loadFixture, mine, time } from "@nomicfoundation/hardhat-toolbox/network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { AbiCoder, ContractTransactionReceipt, FunctionFragment, hexlify, keccak256, toBeHex } from "ethers";

import {
  ALL_CAPS,
  GRACE_SECONDS,
  Registries,
  Status,
  VKEY_HASH,
  addMember,
  addressWord,
  deployMockVerifier,
  deployRegistries,
  erc7201Slot,
  expectUpgradeOnlyByUpgrader,
  minimalDidDoc,
  registerApprovedDid,
  registerOrg,
  skipUnderCoverage,
  slotOffset,
  storageAt,
  unpause,
  uuidV4,
} from "./helpers";
import { DEPTH, ENTRY_TAG, Entry, Hash3, LIVE, NOW, P, PoseidonTree, Q, poseidon3, rootFromChunk, vectors } from "./revocationTree";
import { IKanonRevocationRegistry, KanonNrVerifierV2, MockKanonNrVerifier } from "../../typechain-types";

const NO_REV = "0x" + "00".repeat(16);
const Result = {
  OK: 0n,
  NOT_REVOCABLE: 1n,
  NO_REGISTRY: 2n,
  INPUT_OUT_OF_FIELD: 3n,
  ROOT_NOT_ACCEPTED: 4n,
  NO_VERIFIER: 5n,
  PROOF_INVALID: 6n,
  INVALID_AS_OF: 7n,
} as const;
const MAX_INSERT = 128;
const CIRCUIT = 2;
const MAX_REVOKE = 32;
const CAPACITY = 2 ** 24;
const BLOCK_GAS = 100_000_000n;
const GAS_BUDGET = 80_000_000n;
const STORAGE = erc7201Slot("kanon.v2.KanonRevocationRegistry.dated");
const REGS_SLOT = BigInt(STORAGE) + 30n;

type Proof = IKanonRevocationRegistry.NonRevocationProofStruct;

interface TreeStep {
  step: number;
  op: string;
  time: number;
  leaves?: string[];
  indices?: number[];
  root: string;
  revEpoch: number;
  nextIndex: number;
  revokedCount: number;
}

const STEPS = vectors.tree.steps as TreeStep[];

interface Fixture {
  reg: Registries;
  issuerAdmin: HardhatEthersSigner;
  issuerMember: HardhatEthersSigner;
  outsider: HardhatEthersSigner;
  issuerOrg: string;
  schemaId: string;
  credDefId: string;
  otherCredDefId: string;
  plainCredDefId: string;
}

async function setup(): Promise<Fixture> {
  const reg = await deployRegistries();
  const [issuerAdmin, issuerMember, outsider] = reg.others;
  const issuerOrg = await registerOrg(reg, issuerAdmin);
  await registerApprovedDid(reg, issuerAdmin, issuerOrg);
  await addMember(reg, issuerAdmin, issuerOrg, issuerMember);
  const schemaId = uuidV4();
  await reg.schemas.connect(issuerMember).registerOrgSchema(issuerOrg, schemaId, "Badge", "1.0", ["level"]);
  const credDefId = uuidV4();
  const otherCredDefId = uuidV4();
  const plainCredDefId = uuidV4();
  const cd = reg.credDefs.connect(issuerMember);
  await cd.registerCredDef(issuerOrg, credDefId, issuerOrg, schemaId, "default", "0x01", uuidV4());
  await cd.registerCredDef(issuerOrg, otherCredDefId, issuerOrg, schemaId, "other", "0x01", uuidV4());
  await cd.registerCredDef(issuerOrg, plainCredDefId, issuerOrg, schemaId, "plain", "0x01", NO_REV);
  return { reg, issuerAdmin, issuerMember, outsider, issuerOrg, schemaId, credDefId, otherCredDefId, plainCredDefId };
}

function credDefKey(orgId: string, credDefId: string): string {
  return keccak256(AbiCoder.defaultAbiCoder().encode(["bytes16", "bytes16"], [orgId, credDefId]));
}

function randomLeaf(): bigint {
  return (BigInt(hexlify(randomBytes(31))) % (P - 1n)) + 1n;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function latestTimestamp(): Promise<number> {
  return (await ethers.provider.getBlock("latest"))!.timestamp;
}

async function inOneBlock(send: () => Promise<void>, timestamp?: number): Promise<number> {
  await network.provider.send("evm_setAutomine", [false]);
  try {
    await send();
    if (timestamp !== undefined) await time.setNextBlockTimestamp(timestamp);
    await mine();
  } finally {
    await network.provider.send("evm_setAutomine", [true]);
  }
  return latestTimestamp();
}

describe("KanonRevocationRegistry", function () {
  let f: Fixture;
  let reg: Registries;
  let hash: Hash3;
  let tree: PoseidonTree;
  let key: string;

  before(async function () {
    hash = await poseidon3();
  });

  beforeEach(async function () {
    f = await loadFixture(setup);
    reg = f.reg;
    tree = new PoseidonTree(hash);
    key = credDefKey(f.issuerOrg, f.credDefId);
  });

  async function insert(leaves: bigint[], credDefId = f.credDefId, t: PoseidonTree = tree): Promise<ContractTransactionReceipt> {
    const first = Number((await reg.revocations.registryOf(f.issuerOrg, credDefId)).nextIndex);
    const tx = await reg.revocations.connect(f.issuerMember).insertLeaves(f.issuerOrg, credDefId, leaves, { gasLimit: BLOCK_GAS });
    const receipt = (await tx.wait())!;
    const at = (await receipt.getBlock()).timestamp;
    leaves.forEach((leaf, i) => t.insert(first + i, leaf, at));
    return receipt;
  }

  async function revoke(
    indices: number[],
    signer: HardhatEthersSigner = f.issuerMember,
    credDefId = f.credDefId,
    t: PoseidonTree = tree,
  ): Promise<ContractTransactionReceipt> {
    const tx = await reg.revocations.connect(signer).revoke(f.issuerOrg, credDefId, indices, { gasLimit: BLOCK_GAS });
    const receipt = (await tx.wait())!;
    const at = (await receipt.getBlock()).timestamp;
    for (const i of indices) t.revoke(i, at);
    return receipt;
  }

  async function root(credDefId = f.credDefId): Promise<bigint> {
    return (await reg.revocations.registryOf(f.issuerOrg, credDefId)).root;
  }

  async function acceptable(r: bigint, credDefId = f.credDefId): Promise<boolean> {
    return reg.revocations.isRootAcceptable(f.issuerOrg, credDefId, r);
  }

  async function setNextIndex(credDefId: string, next: number): Promise<void> {
    const slot = keccak256(AbiCoder.defaultAbiCoder().encode(["bytes32", "uint256"], [credDefKey(f.issuerOrg, credDefId), REGS_SLOT]));
    const word = BigInt(await ethers.provider.getStorage(await reg.revocations.getAddress(), slot));
    const mask = 0xffffffffn << 40n;
    const updated = (word & ~mask) | (BigInt(next) << 40n);
    await network.provider.send("hardhat_setStorageAt", [await reg.revocations.getAddress(), slot, toBeHex(updated, 32)]);
  }

  describe("hasher and vectors", function () {
    it("PoseidonT4 matches circomlibjs and the vector file", async function () {
      const inputs = vectors.poseidonT4.inputs.map(BigInt) as [bigint, bigint, bigint];
      expect(inputs).to.deep.equal([2n, 0n, 0n]);
      const onChain = await reg.hasher.hash(inputs);
      expect(onChain).to.equal(BigInt(vectors.poseidonT4.hash));
      expect(onChain).to.equal(hash(2n, 0n, 0n));
      for (let i = 0; i < 5; i++) {
        const a = randomLeaf();
        const b = randomLeaf();
        expect(await reg.hasher.hash([2n, a, b])).to.equal(hash(2n, a, b));
      }
    });

    it("zero hashes, zeroRoot and constants match the vectors", async function () {
      const r = reg.revocations;
      expect(await r.zeroRoot()).to.equal(BigInt(vectors.zeroRoot));
      expect(tree.zeros.map(String)).to.deep.equal(vectors.zeros);
      for (let level = 0; level <= DEPTH; level++) {
        expect(await r.nodeAt(f.issuerOrg, f.credDefId, level, 0)).to.equal(BigInt(vectors.zeros[level]));
      }
      expect(await r.DEPTH()).to.equal(BigInt(vectors.constants.depth));
      expect(await r.NODE_TAG()).to.equal(BigInt(vectors.constants.tags.NODE_TAG));
      expect(await r.CHUNK_BITS()).to.equal(BigInt(vectors.constants.chunkBits));
      expect(await r.ENTRY_TAG()).to.equal(ENTRY_TAG);
      expect(await r.LIVE()).to.equal(LIVE);
      expect(await r.NOW()).to.equal(NOW);
      expect(MAX_INSERT).to.equal(vectors.constants.maxInsert);
      expect(await r.activeCircuit()).to.equal(BigInt(vectors.constants.circuitId));
      expect(await r.MAX_INSERT()).to.equal(BigInt(MAX_INSERT));
      expect(await r.MAX_REVOKE()).to.equal(BigInt(MAX_REVOKE));
      expect(await r.MAX_GRACE_SECONDS()).to.equal(600n);
    });

    it("entry hashes match the vectors", async function () {
      for (const e of vectors.entryHashes) {
        expect(BigInt(e.times)).to.equal(BigInt(e.issuedAt) + BigInt(e.revokedAt) * 2n ** 64n);
        expect(await reg.hasher.hash([ENTRY_TAG, BigInt(e.leaf), BigInt(e.times)])).to.equal(BigInt(e.entry));
      }
    });

    it("credDefFelt is key(org, credDef) mod p", async function () {
      for (const c of vectors.credDefFeltCases) {
        expect(await reg.revocations.credDefFelt(c.issuerOrgId, c.credDefId)).to.equal(BigInt(c.credDefFelt));
        expect(credDefKey(c.issuerOrgId, c.credDefId)).to.equal(c.credDefKey);
      }
      expect(vectors.credDefFeltCases.some((c) => c.keyAtOrAboveP)).to.equal(true);
    });

    it("replays the vector script of 5 inserts, 2 revokes and 1 insert", async function () {
      for (const step of STEPS) {
        await time.setNextBlockTimestamp(step.time);
        if (step.op === "insert") {
          await insert(step.leaves!.map(BigInt));
        } else {
          await revoke(step.indices!);
        }
        const r = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
        expect(r.root, `step ${step.step}`).to.equal(BigInt(step.root));
        expect(r.revEpoch).to.equal(BigInt(step.revEpoch));
        expect(r.nextIndex).to.equal(BigInt(step.nextIndex));
        expect(r.revokedCount).to.equal(BigInt(step.revokedCount));
        expect(tree.root()).to.equal(BigInt(step.root));
      }
      const [leaves, times, upper, chunkRoot, epoch, next] = await reg.revocations.chunk(f.issuerOrg, f.credDefId, 0);
      const fin = vectors.tree.final;
      expect(leaves.map(String)).to.deep.equal(fin.chunk0.leaves);
      expect(times.map(String)).to.deep.equal(fin.chunk0.times);
      expect(upper.map(String)).to.deep.equal(fin.chunk0.upperSiblings);
      expect([chunkRoot, epoch, next]).to.deep.equal([BigInt(fin.root), BigInt(fin.revEpoch), BigInt(fin.nextIndex)]);
      for (const e of [...fin.livePaths, ...fin.revokedPaths]) {
        expect(tree.path(e.index).map(String)).to.deep.equal(e.pathElements);
        const onChain = await reg.revocations.entryAt(f.issuerOrg, f.credDefId, e.index);
        expect([...onChain]).to.deep.equal([BigInt(e.leaf), BigInt(e.issuedAt), BigInt(e.revokedAt)]);
        expect(await reg.revocations.nodeAt(f.issuerOrg, f.credDefId, 0, e.index)).to.equal(BigInt(e.entry));
      }
    });

    it("the root from before a credential's insert does not come back when that credential is revoked", async function () {
      await insert([randomLeaf()]);
      const before = await root();
      await insert([randomLeaf()]);
      await revoke([1]);
      expect(await root()).to.not.equal(before);
      await time.increase(GRACE_SECONDS + 1);
      expect(await acceptable(before)).to.equal(false);
    });

    it("the vector copy matches sdk/test/vectors when the sdk is checked out next to contracts", async function () {
      const sdkCopy = join(__dirname, "..", "..", "..", "sdk", "test", "vectors", "revocation-v2.json");
      if (!existsSync(sdkCopy)) this.skip();
      expect(JSON.parse(readFileSync(sdkCopy, "utf8"))).to.deep.equal(vectors);
    });
  });

  describe("root parity property", function () {
    for (const seed of [1, 7, 42]) {
      it(`on-chain root equals the JS tree after random inserts and revokes (seed ${seed})`, async function () {
        const rnd = mulberry32(seed);
        let next = 0;
        for (let op = 0; op < 30; op++) {
          if (next === 0 || rnd() < 0.6) {
            const n = 1 + Math.floor(rnd() * 12);
            await insert(Array.from({ length: n }, () => randomLeaf()));
            next += n;
          } else {
            const n = 1 + Math.floor(rnd() * 5);
            await revoke(Array.from({ length: n }, () => Math.floor(rnd() * next)));
          }
          expect(await root(), `seed ${seed} op ${op}`).to.equal(tree.root());
        }
        const [leaves, times, upper, chunkRoot] = await reg.revocations.chunk(f.issuerOrg, f.credDefId, 0);
        expect([...leaves]).to.deep.equal(Array.from({ length: 256 }, (_, i) => tree.leaf(i)));
        expect([...times]).to.deep.equal(Array.from({ length: 256 }, (_, i) => tree.times(i)));
        expect([...upper]).to.deep.equal(tree.upperSiblings(0));
        expect(rootFromChunk(hash, 0, [...leaves], [...times], [...upper])).to.equal(chunkRoot);
        for (const [level, index] of [[1, 0], [3, 1], [8, 0], [23, 1]]) {
          expect(await reg.revocations.nodeAt(f.issuerOrg, f.credDefId, level, index)).to.equal(tree.node(level, index));
        }
      });
    }

    it("chunk 1 and its upper siblings match after crossing 256 leaves", async function () {
      for (let i = 0; i < 256 / MAX_INSERT; i++) await insert(Array.from({ length: MAX_INSERT }, () => randomLeaf()));
      await insert(Array.from({ length: 40 }, () => randomLeaf()));
      await revoke([3, 255, 256, 290]);
      for (const c of [0, 1, 2]) {
        const [leaves, times, upper, chunkRoot, , next] = await reg.revocations.chunk(f.issuerOrg, f.credDefId, c);
        expect([...leaves]).to.deep.equal(Array.from({ length: 256 }, (_, i) => tree.leaf(c * 256 + i)));
        expect([...times]).to.deep.equal(Array.from({ length: 256 }, (_, i) => tree.times(c * 256 + i)));
        expect([...upper]).to.deep.equal(tree.upperSiblings(c));
        expect(rootFromChunk(hash, c, [...leaves], [...times], [...upper])).to.equal(tree.root());
        expect(chunkRoot).to.equal(tree.root());
        expect(next).to.equal(296n);
      }
    });

    it("works at the right edge of the 2^24 tree", async function () {
      await insert([randomLeaf()]);
      await setNextIndex(f.credDefId, CAPACITY - 2);
      await insert([randomLeaf(), randomLeaf()]);
      expect(await root()).to.equal(tree.root());
      await revoke([CAPACITY - 1, 0]);
      expect(await root()).to.equal(tree.root());
      const last = 2 ** 16 - 1;
      const [leaves, times, upper] = await reg.revocations.chunk(f.issuerOrg, f.credDefId, last);
      expect(rootFromChunk(hash, last, [...leaves], [...times], [...upper])).to.equal(tree.root());
    });
  });

  describe("junk roots", function () {
    it("no write function takes a root", async function () {
      const writes = reg.revocations.interface.fragments
        .filter((fr): fr is FunctionFragment => fr instanceof FunctionFragment)
        .filter((fr) => !fr.constant);
      const names = writes.map((fr) => fr.name);
      expect(names).to.include.members(["insertLeaves", "revoke"]);
      for (const fr of writes) {
        const text = fr.format("full");
        expect(text, text).to.not.match(/root|NonRevocationProof|uint256\[8\]/i);
      }
    });

    it("isRootAcceptable is false for random values, an unproduced root, an out of field root and another tree", async function () {
      await insert([randomLeaf(), randomLeaf()]);
      const r = await root();
      expect(await acceptable(r)).to.equal(true);
      for (let i = 0; i < 5; i++) expect(await acceptable(BigInt(hexlify(randomBytes(32))))).to.equal(false);
      const fake = new PoseidonTree(hash);
      fake.set(0, randomLeaf());
      expect(await acceptable(fake.root())).to.equal(false);
      expect(await acceptable(r + P)).to.equal(false);
      expect(await acceptable(P)).to.equal(false);
      expect(await acceptable(0n)).to.equal(false);
      expect(await acceptable(r, f.otherCredDefId)).to.equal(false);
      expect(await acceptable(r, f.plainCredDefId)).to.equal(false);
      expect(await acceptable(BigInt(vectors.zeroRoot), f.otherCredDefId)).to.equal(false);
    });
  });

  describe("stale roots", function () {
    it("a root from before an insert stays accepted", async function () {
      await insert([randomLeaf()]);
      const before = await root();
      await insert([randomLeaf(), randomLeaf()]);
      await time.increase(30 * 24 * 3600);
      expect(await acceptable(before)).to.equal(true);
      expect(await acceptable(BigInt(vectors.zeroRoot))).to.equal(true);
      expect(await acceptable(await root())).to.equal(true);
    });

    it("a pre-revoke root is accepted until graceSeconds and rejected one second after", async function () {
      await insert([randomLeaf(), randomLeaf(), randomLeaf()]);
      const before = await root();
      await revoke([1]);
      const t = await latestTimestamp();
      const after = await root();
      const r = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
      expect(r.revEpochStartedAt).to.equal(BigInt(t));
      expect(await acceptable(before)).to.equal(true);
      await time.increaseTo(t + GRACE_SECONDS);
      expect(await latestTimestamp()).to.equal(t + GRACE_SECONDS);
      expect(await acceptable(before)).to.equal(true);
      await network.provider.send("evm_increaseTime", [1]);
      await mine();
      expect(await latestTimestamp()).to.equal(t + GRACE_SECONDS + 1);
      expect(await acceptable(before)).to.equal(false);
      expect(await acceptable(after)).to.equal(true);
    });

    it("an insert after a revoke does not extend the old root's grace", async function () {
      await insert([randomLeaf(), randomLeaf()]);
      const before = await root();
      await revoke([0]);
      const t = await latestTimestamp();
      await insert([randomLeaf()]);
      const afterInsert = await root();
      await time.increaseTo(t + GRACE_SECONDS + 1);
      expect(await acceptable(before)).to.equal(false);
      expect(await acceptable(afterInsert)).to.equal(true);
    });

    it("a second revoke does not cut the grace of roots from before the first one", async function () {
      await insert([randomLeaf(), randomLeaf(), randomLeaf()]);
      const r0 = await root();
      await revoke([0]);
      const t1 = await latestTimestamp();
      const r1 = await root();
      await time.increaseTo(t1 + 5);
      await revoke([1]);
      const t2 = await latestTimestamp();
      expect(await acceptable(r0)).to.equal(true);
      expect(await acceptable(r1)).to.equal(true);
      await time.increaseTo(t1 + GRACE_SECONDS);
      expect(await acceptable(r0)).to.equal(true);
      await time.increaseTo(t1 + GRACE_SECONDS + 1);
      expect(await acceptable(r0)).to.equal(false);
      expect(await acceptable(r1)).to.equal(true);
      await time.increaseTo(t2 + GRACE_SECONDS);
      expect(await acceptable(r1)).to.equal(true);
      await time.increaseTo(t2 + GRACE_SECONDS + 1);
      expect(await acceptable(r1)).to.equal(false);
      expect(await acceptable(await root())).to.equal(true);
    });

    it("two revokes mined in one block keep the old root for the grace period", async function () {
      await insert([randomLeaf(), randomLeaf(), randomLeaf()]);
      const r0 = await root();
      const t = await inOneBlock(async () => {
        await reg.revocations.connect(f.issuerMember).revoke(f.issuerOrg, f.credDefId, [0], { gasLimit: 10_000_000n });
        await reg.revocations.connect(f.issuerMember).revoke(f.issuerOrg, f.credDefId, [1], { gasLimit: 10_000_000n });
      });
      const state = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
      expect(state.revEpoch).to.equal(2n);
      expect(state.revokedCount).to.equal(2n);
      expect(await acceptable(r0)).to.equal(true);
      await time.increaseTo(t + GRACE_SECONDS);
      expect(await acceptable(r0)).to.equal(true);
      await time.increaseTo(t + GRACE_SECONDS + 1);
      expect(await acceptable(r0)).to.equal(false);
    });

    it("property: a root lives until grace after the revoke that ended its epoch, and never holds a leaf revoked longer ago", async function () {
      skipUnderCoverage(this);
      const rnd = mulberry32(99);
      const revokedAt = new Map<number, number>();
      const roots: { root: bigint; epoch: number; live: number[] }[] = [];
      const epochStart: number[] = [0];
      let next = 0;
      const snapshot = async (): Promise<void> => {
        const state = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
        const live = Array.from({ length: next }, (_, i) => i).filter((i) => tree.isLive(i));
        roots.push({ root: state.root, epoch: Number(state.revEpoch), live });
      };
      for (let op = 0; op < 40; op++) {
        if (next < 4 || rnd() < 0.4) {
          const n = 1 + Math.floor(rnd() * 4);
          await insert(Array.from({ length: n }, () => randomLeaf()));
          next += n;
        } else {
          const indices = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => Math.floor(rnd() * next));
          const fresh = indices.filter((i) => tree.isLive(i));
          await revoke(indices);
          if (fresh.length > 0) {
            const t = await latestTimestamp();
            epochStart.push(t);
            for (const i of fresh) if (!revokedAt.has(i)) revokedAt.set(i, t);
          }
        }
        await snapshot();
        await time.increase(1 + Math.floor(rnd() * 25));
        const now = (await latestTimestamp()) + 0;
        const current = epochStart.length - 1;
        for (const r of roots) {
          const ok = await acceptable(r.root);
          const latest = roots.filter((x) => x.root === r.root).pop()!;
          const expected = latest.epoch === current || now <= epochStart[latest.epoch + 1] + GRACE_SECONDS;
          expect(ok, `op ${op} epoch ${latest.epoch} of ${current}`).to.equal(expected);
          if (!ok) continue;
          for (const i of latest.live) {
            const tr = revokedAt.get(i);
            expect(tr === undefined || now <= tr + GRACE_SECONDS, `op ${op}: accepted root holds leaf ${i} revoked at ${tr}`).to.equal(true);
          }
        }
      }
      expect(epochStart.length).to.be.greaterThan(5);
    });

    it("graceSeconds = 0 accepts only in the revoke block and rejects at the next block", async function () {
      await reg.revocations.connect(reg.roles.config).setGraceSeconds(0);
      await insert([randomLeaf(), randomLeaf()]);
      const before = await root();
      await revoke([0]);
      expect(await acceptable(before)).to.equal(true);
      await mine();
      expect(await acceptable(before)).to.equal(false);
    });

    it("a pre-revoke root is still rejected 30 days later with no updates (v1 regression)", async function () {
      await insert([randomLeaf(), randomLeaf()]);
      const before = await root();
      await revoke([1]);
      await network.provider.send("evm_increaseTime", [30 * 24 * 3600]);
      await mine();
      expect(await acceptable(before)).to.equal(false);
      expect(await acceptable(await root())).to.equal(true);
    });

    it("raising graceSeconds does not bring back a root its revoke already closed (REV-015)", async function () {
      await insert([randomLeaf(), randomLeaf()]);
      const before = await root();
      await revoke([0]);
      const t = await latestTimestamp();
      await time.increaseTo(t + 120);
      expect(await acceptable(before)).to.equal(false);
      await reg.revocations.connect(reg.roles.config).setGraceSeconds(600);
      expect(await acceptable(before)).to.equal(false);

      const open = await root();
      await revoke([1]);
      const t2 = await latestTimestamp();
      await time.increaseTo(t2 + 600);
      expect(await acceptable(open)).to.equal(true);
      await time.increaseTo(t2 + 601);
      expect(await acceptable(open)).to.equal(false);
    });

    it("lowering graceSeconds cuts an open window at once", async function () {
      await insert([randomLeaf(), randomLeaf()]);
      const before = await root();
      await revoke([0]);
      const t = await latestTimestamp();
      await reg.revocations.connect(reg.roles.config).setGraceSeconds(10);
      await time.increaseTo(t + 10);
      expect(await acceptable(before)).to.equal(true);
      await time.increaseTo(t + 11);
      expect(await acceptable(before)).to.equal(false);
    });
  });

  describe("revoke", function () {
    beforeEach(async function () {
      await insert([randomLeaf(), randomLeaf(), randomLeaf(), randomLeaf()]);
    });

    it("takes only indices, records the block time and matches the JS tree", async function () {
      const frag = reg.revocations.interface.getFunction("revoke")!;
      expect(frag.inputs.map((i) => i.type)).to.deep.equal(["bytes16", "bytes16", "uint32[]"]);
      const r = reg.revocations.connect(f.issuerMember);
      expect(await r.revoke.staticCall(f.issuerOrg, f.credDefId, [2])).to.equal(1n);
      const issued = await reg.revocations.entryAt(f.issuerOrg, f.credDefId, 2);
      const tx = await r.revoke(f.issuerOrg, f.credDefId, [2]);
      const at = await latestTimestamp();
      tree.revoke(2, at);
      await expect(tx).to.emit(reg.revocations, "LeafRevoked").withArgs(key, 2);
      await expect(tx).to.emit(reg.revocations, "RootUpdated").withArgs(key, tree.root(), 1, 4, 1);
      expect([...(await reg.revocations.entryAt(f.issuerOrg, f.credDefId, 2))]).to.deep.equal([issued.leaf, issued.issuedAt, BigInt(at)]);
      expect(await root()).to.equal(tree.root());
    });

    it("revoking twice is a no-op that keeps the first date, with no epoch bump", async function () {
      await revoke([1]);
      const before = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
      const entry = await reg.revocations.entryAt(f.issuerOrg, f.credDefId, 1);
      await time.increase(100);
      const r = reg.revocations.connect(f.issuerMember);
      expect(await r.revoke.staticCall(f.issuerOrg, f.credDefId, [1, 1])).to.equal(0n);
      await expect(r.revoke(f.issuerOrg, f.credDefId, [1])).to.not.emit(reg.revocations, "RootUpdated");
      const after = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
      expect(after).to.deep.equal(before);
      expect(await reg.revocations.entryAt(f.issuerOrg, f.credDefId, 1)).to.deep.equal(entry);
    });

    it("counts a repeated index in one batch once", async function () {
      const r = reg.revocations.connect(f.issuerMember);
      expect(await r.revoke.staticCall(f.issuerOrg, f.credDefId, [3, 0, 3, 0])).to.equal(2n);
      await revoke([3, 0, 3, 0]);
      const state = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
      expect([state.revEpoch, state.revokedCount]).to.deep.equal([1n, 2n]);
      expect(state.root).to.equal(tree.root());
    });

    it("works in every org status, including REVOKED", async function () {
      for (const path of [[Status.SUSPENDED], [Status.ARCHIVED], [Status.REVOKED], [Status.SUSPENDED, Status.REVOKED]]) {
        f = await loadFixture(setup);
        tree = new PoseidonTree(hash);
        await insert([randomLeaf(), randomLeaf()]);
        for (const s of path) await reg.orgs.connect(reg.roles.governance).setOrgStatus(f.issuerOrg, s);
        await revoke([0]);
        await revoke([1], f.issuerAdmin);
        expect(await root(), `org ${path}`).to.equal(tree.root());
      }
    });

    it("works in every issuer DID status", async function () {
      for (const s of [Status.SUSPENDED, Status.ARCHIVED, Status.REVOKED]) {
        f = await loadFixture(setup);
        tree = new PoseidonTree(hash);
        await insert([randomLeaf()]);
        await reg.dids.connect(reg.roles.governance).setDidStatus(f.issuerOrg, s);
        await revoke([0]);
        expect(await root()).to.equal(tree.root());
      }
    });

    it("works while the cred def is SUSPENDED, ARCHIVED or REVOKED", async function () {
      const gov = reg.credDefs.connect(reg.roles.governance);
      await gov.setCredDefStatus(f.issuerOrg, f.credDefId, Status.SUSPENDED);
      await revoke([0]);
      await gov.setCredDefStatus(f.issuerOrg, f.credDefId, Status.APPROVED);
      await reg.credDefs.connect(f.issuerAdmin).setCredDefStatus(f.issuerOrg, f.credDefId, Status.ARCHIVED);
      await revoke([1]);
      await gov.setCredDefStatus(f.issuerOrg, f.credDefId, Status.REVOKED);
      await revoke([2]);
      expect(await root()).to.equal(tree.root());
    });

    it("works while the contract is paused", async function () {
      await reg.revocations.connect(reg.roles.pauser).pause();
      await revoke([0, 1]);
      expect(await root()).to.equal(tree.root());
      expect(await acceptable(tree.root())).to.equal(true);
    });

    it("works for GOVERNANCE_ROLE, which is not an org member", async function () {
      expect(await reg.orgs.isMember(f.issuerOrg, reg.roles.governance.address)).to.equal(false);
      await revoke([3], reg.roles.governance);
      expect((await reg.revocations.entryAt(f.issuerOrg, f.credDefId, 3)).revokedAt).to.equal(BigInt(await latestTimestamp()));
    });

    it("rejects a non-member, a former member and other role holders", async function () {
      const r = reg.revocations;
      for (const caller of [f.outsider, reg.roles.admin, reg.roles.config, reg.roles.pauser, reg.roles.upgrader]) {
        await expect(r.connect(caller).revoke(f.issuerOrg, f.credDefId, [0]))
          .to.be.revertedWithCustomError(r, "NotOrgMember")
          .withArgs(f.issuerOrg, caller.address);
      }
      await reg.orgs.connect(f.issuerMember).leaveOrg();
      await expect(r.connect(f.issuerMember).revoke(f.issuerOrg, f.credDefId, [0])).to.be.revertedWithCustomError(
        r,
        "NotOrgMember",
      );
      const otherOrg = await registerOrg(reg, f.outsider);
      await expect(r.connect(f.outsider).revoke(f.issuerOrg, f.credDefId, [0])).to.be.revertedWithCustomError(r, "NotOrgMember");
      await expect(r.connect(f.outsider).revoke(otherOrg, f.credDefId, [0]))
        .to.be.revertedWithCustomError(r, "IndexOutOfRange")
        .withArgs(0, 0);
    });

    it("checks indices and batch size", async function () {
      const r = reg.revocations.connect(f.issuerMember);
      await expect(r.revoke(f.issuerOrg, f.credDefId, [4])).to.be.revertedWithCustomError(r, "IndexOutOfRange").withArgs(4, 4);
      await expect(r.revoke(f.issuerOrg, f.credDefId, [0, 2 ** 32 - 1])).to.be.revertedWithCustomError(r, "IndexOutOfRange");
      await expect(r.revoke(f.issuerOrg, f.otherCredDefId, [0])).to.be.revertedWithCustomError(r, "IndexOutOfRange").withArgs(0, 0);
      await expect(r.revoke(f.issuerOrg, f.credDefId, [])).to.be.revertedWithCustomError(r, "EmptyBatch");
      await expect(r.revoke(f.issuerOrg, f.credDefId, Array(MAX_REVOKE + 1).fill(0)))
        .to.be.revertedWithCustomError(r, "BatchTooLarge")
        .withArgs(MAX_REVOKE + 1, MAX_REVOKE);
      await r.revoke(f.issuerOrg, f.credDefId, Array(MAX_REVOKE).fill(0));
    });
  });

  describe("insertLeaves", function () {
    it("creates the registry on first use and appends leaves", async function () {
      const r = reg.revocations.connect(f.issuerMember);
      const leaves = [randomLeaf(), randomLeaf()];
      expect(await r.insertLeaves.staticCall(f.issuerOrg, f.credDefId, leaves)).to.equal(0n);
      const tx = await r.insertLeaves(f.issuerOrg, f.credDefId, leaves);
      const at = await latestTimestamp();
      leaves.forEach((l, i) => tree.insert(i, l, at));
      await expect(tx).to.emit(reg.revocations, "RevocationRegistryCreated").withArgs(key, f.issuerOrg, f.credDefId, CIRCUIT);
      await expect(tx).to.emit(reg.revocations, "LeafInserted").withArgs(key, 0, leaves[0]);
      await expect(tx).to.emit(reg.revocations, "LeafInserted").withArgs(key, 1, leaves[1]);
      await expect(tx).to.emit(reg.revocations, "RootUpdated").withArgs(key, tree.root(), 0, 2, 0);
      const state = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
      expect(state.exists).to.equal(true);
      expect(state.circuit).to.equal(BigInt(CIRCUIT));
      expect(state.createdAt).to.equal(BigInt(await latestTimestamp()));
      expect([state.nextIndex, state.revokedCount, state.revEpoch, state.revEpochStartedAt]).to.deep.equal([2n, 0n, 0n, 0n]);

      const more = [randomLeaf()];
      expect(await r.insertLeaves.staticCall(f.issuerOrg, f.credDefId, more)).to.equal(2n);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, more)).to.not.emit(reg.revocations, "RevocationRegistryCreated");
      tree.insert(2, more[0], await latestTimestamp());
      expect(await root()).to.equal(tree.root());
      expect([...(await reg.revocations.entryAt(f.issuerOrg, f.credDefId, 2))]).to.deep.equal([more[0], BigInt(await latestTimestamp()), LIVE]);
    });

    it("a missing registry reads as empty", async function () {
      const state = await reg.revocations.registryOf(f.issuerOrg, f.credDefId);
      expect(state.exists).to.equal(false);
      const [leaves, times, , chunkRoot, epoch, next] = await reg.revocations.chunk(f.issuerOrg, f.credDefId, 0);
      expect([chunkRoot, epoch, next]).to.deep.equal([BigInt(vectors.zeroRoot), 0n, 0n]);
      expect([...leaves, ...times].every((v) => v === 0n)).to.equal(true);
      expect(await acceptable(BigInt(vectors.zeroRoot))).to.equal(false);
    });

    it("is blocked while paused", async function () {
      await reg.revocations.connect(reg.roles.pauser).pause();
      await expect(
        reg.revocations.connect(f.issuerMember).insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()]),
      ).to.be.revertedWithCustomError(reg.revocations, "EnforcedPause");
      await unpause(reg.revocations, reg.roles);
      await insert([randomLeaf()]);
    });

    it("needs a member of an APPROVED org with canIssue and an APPROVED DID", async function () {
      const r = reg.revocations;
      const ins = (signer: HardhatEthersSigner = f.issuerMember) => r.connect(signer).insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()]);
      for (const caller of [f.outsider, reg.roles.governance]) {
        await expect(ins(caller)).to.be.revertedWithCustomError(r, "NotOrgMember").withArgs(f.issuerOrg, caller.address);
      }
      const orgs = reg.orgs.connect(reg.roles.governance);
      await orgs.setOrgStatus(f.issuerOrg, Status.SUSPENDED);
      await expect(ins()).to.be.revertedWithCustomError(r, "OrgNotApproved").withArgs(f.issuerOrg);
      await orgs.setOrgStatus(f.issuerOrg, Status.APPROVED);
      await orgs.setCapabilities(f.issuerOrg, { ...ALL_CAPS, canIssue: false });
      await expect(ins()).to.be.revertedWithCustomError(r, "MissingCapability").withArgs(f.issuerOrg);
      await orgs.setCapabilities(f.issuerOrg, ALL_CAPS);
      const dids = reg.dids.connect(reg.roles.governance);
      for (const s of [Status.SUSPENDED, Status.ARCHIVED]) {
        await dids.setDidStatus(f.issuerOrg, s);
        await expect(ins()).to.be.revertedWithCustomError(r, "DidNotApproved").withArgs(f.issuerOrg);
        if (s === Status.SUSPENDED) await dids.setDidStatus(f.issuerOrg, Status.APPROVED);
      }
    });

    it("refuses an ARCHIVED org", async function () {
      await reg.orgs.connect(reg.roles.governance).setOrgStatus(f.issuerOrg, Status.ARCHIVED);
      await expect(reg.revocations.connect(f.issuerMember).insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()]))
        .to.be.revertedWithCustomError(reg.revocations, "OrgNotApproved")
        .withArgs(f.issuerOrg);
    });

    it("needs a PENDING DID to be approved first", async function () {
      const pendingOrg = await registerOrg(reg, f.outsider);
      await reg.dids.connect(f.outsider).registerDid(pendingOrg, minimalDidDoc());
      const ins = () => reg.revocations.connect(f.outsider).insertLeaves(pendingOrg, f.credDefId, [randomLeaf()]);
      await expect(ins()).to.be.revertedWithCustomError(reg.revocations, "DidNotApproved").withArgs(pendingOrg);
      await reg.dids.connect(reg.roles.governance).setDidStatus(pendingOrg, Status.APPROVED);
      await expect(ins()).to.be.revertedWithCustomError(reg.credDefs, "CredDefNotFound").withArgs(pendingOrg, f.credDefId);
    });

    it("needs a revocable, APPROVED cred def", async function () {
      const r = reg.revocations.connect(f.issuerMember);
      await expect(r.insertLeaves(f.issuerOrg, f.plainCredDefId, [randomLeaf()]))
        .to.be.revertedWithCustomError(r, "NotRevocable")
        .withArgs(f.issuerOrg, f.plainCredDefId);
      const missing = uuidV4();
      await expect(r.insertLeaves(f.issuerOrg, missing, [randomLeaf()]))
        .to.be.revertedWithCustomError(r, "CredDefNotFound")
        .withArgs(f.issuerOrg, missing);
      const gov = reg.credDefs.connect(reg.roles.governance);
      await gov.setCredDefStatus(f.issuerOrg, f.credDefId, Status.SUSPENDED);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()]))
        .to.be.revertedWithCustomError(r, "CredDefNotApproved")
        .withArgs(f.issuerOrg, f.credDefId);
      await gov.setCredDefStatus(f.issuerOrg, f.credDefId, Status.APPROVED);
      await reg.credDefs.connect(f.issuerAdmin).setCredDefStatus(f.issuerOrg, f.credDefId, Status.ARCHIVED);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()])).to.be.revertedWithCustomError(r, "CredDefNotApproved");
    });

    it("DuplicateLeaf on a retry, inside one batch and for a revoked leaf", async function () {
      const r = reg.revocations.connect(f.issuerMember);
      const leaves = [randomLeaf(), randomLeaf(), randomLeaf()];
      await insert(leaves);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, leaves))
        .to.be.revertedWithCustomError(r, "DuplicateLeaf")
        .withArgs(leaves[0], 0);
      const fresh = randomLeaf();
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [fresh, fresh]))
        .to.be.revertedWithCustomError(r, "DuplicateLeaf")
        .withArgs(fresh, 3);
      await revoke([1]);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf(), leaves[1]]))
        .to.be.revertedWithCustomError(r, "DuplicateLeaf")
        .withArgs(leaves[1], 1);
      await insert([leaves[1]], f.otherCredDefId, new PoseidonTree(hash));
    });

    it("leafIndexOf finds an inserted leaf, also after revoke and while inserts are refused", async function () {
      const r = reg.revocations;
      const leaves = [randomLeaf(), randomLeaf()];
      expect(await r.leafIndexOf(f.issuerOrg, f.credDefId, leaves[1])).to.deep.equal([false, 0n]);
      await insert(leaves);
      expect(await r.leafIndexOf(f.issuerOrg, f.credDefId, leaves[0])).to.deep.equal([true, 0n]);
      expect(await r.leafIndexOf(f.issuerOrg, f.credDefId, leaves[1])).to.deep.equal([true, 1n]);
      await revoke([1]);
      await reg.orgs.connect(reg.roles.governance).setOrgStatus(f.issuerOrg, Status.SUSPENDED);
      await expect(insert([randomLeaf()])).to.be.reverted;
      expect(await r.leafIndexOf(f.issuerOrg, f.credDefId, leaves[1])).to.deep.equal([true, 1n]);
      expect(await r.leafIndexOf(f.issuerOrg, f.otherCredDefId, leaves[1])).to.deep.equal([false, 0n]);
      expect(await r.leafIndexOf(f.issuerOrg, f.credDefId, randomLeaf())).to.deep.equal([false, 0n]);
    });

    it("checks leaf range and batch size", async function () {
      const r = reg.revocations.connect(f.issuerMember);
      for (const bad of [0n, P, P + 1n, 2n ** 256n - 1n]) {
        await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf(), bad]))
          .to.be.revertedWithCustomError(r, "InvalidLeaf")
          .withArgs(bad);
      }
      await insert([P - 1n, 1n]);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [])).to.be.revertedWithCustomError(r, "EmptyBatch");
      const big = Array.from({ length: MAX_INSERT + 1 }, () => randomLeaf());
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, big))
        .to.be.revertedWithCustomError(r, "BatchTooLarge")
        .withArgs(MAX_INSERT + 1, MAX_INSERT);
      expect(await root()).to.equal(tree.root());
    });

    it("stops at 2^24 leaves", async function () {
      const r = reg.revocations.connect(f.issuerMember);
      await insert([randomLeaf()]);
      await setNextIndex(f.credDefId, CAPACITY - 2);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf(), randomLeaf(), randomLeaf()]))
        .to.be.revertedWithCustomError(r, "RegistryFull")
        .withArgs(CAPACITY - 2, 3);
      await insert([randomLeaf(), randomLeaf()]);
      await expect(r.insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()]))
        .to.be.revertedWithCustomError(r, "RegistryFull")
        .withArgs(CAPACITY, 1);
      expect(await root()).to.equal(tree.root());
    });

    it("keeps one tree per cred def", async function () {
      const other = new PoseidonTree(hash);
      const leaf = randomLeaf();
      await insert([leaf]);
      await insert([leaf, randomLeaf()], f.otherCredDefId, other);
      expect(await root()).to.equal(tree.root());
      expect(await root(f.otherCredDefId)).to.equal(other.root());
      expect(await root()).to.not.equal(await root(f.otherCredDefId));
    });
  });

  describe("verifyNonRevocation", function () {
    const nonce = BigInt(vectors.presentation.nonce);
    const revealDigest = BigInt(vectors.presentation.revealDigest);
    const presentationTag = BigInt(vectors.presentation.presentationTag);
    const tagSalt = BigInt(vectors.presentation.tagSalt);
    const words = Array.from({ length: 8 }, (_, i) => 1000n + BigInt(i));

    async function credDefFelt(credDefId = f.credDefId): Promise<bigint> {
      return reg.revocations.credDefFelt(f.issuerOrg, credDefId);
    }

    async function accepted(verifier: MockKanonNrVerifier, r: bigint, credDefId = f.credDefId, asOf = NOW): Promise<Proof> {
      await verifier.accept(words, [r, await credDefFelt(credDefId), nonce, revealDigest, presentationTag, tagSalt, asOf]);
      return { proof: words, root: r, nonce, revealDigest, presentationTag, tagSalt };
    }

    async function verify(p: Proof, credDefId = f.credDefId): Promise<bigint> {
      return reg.revocations.verifyNonRevocation(f.issuerOrg, credDefId, p);
    }

    beforeEach(async function () {
      await insert([randomLeaf(), randomLeaf(), randomLeaf()]);
    });

    it("returns OK for the accepted proof and PROOF_INVALID when any public input or proof word changes", async function () {
      const r = await root();
      const p = await accepted(reg.verifier, r);
      expect(await verify(p)).to.equal(Result.OK);
      for (const field of ["nonce", "revealDigest", "presentationTag", "tagSalt"] as const) {
        expect(await verify({ ...p, [field]: (p[field] as bigint) + 1n }), field).to.equal(Result.PROOF_INVALID);
      }
      for (let i = 0; i < 8; i++) {
        const proof = [...words];
        proof[i] += 1n;
        expect(await verify({ ...p, proof }), `word ${i}`).to.equal(Result.PROOF_INVALID);
      }
      const swapped = [words[0], words[1], words[3], words[2], words[5], words[4], words[6], words[7]];
      expect(await verify({ ...p, proof: swapped })).to.equal(Result.PROOF_INVALID);

      await insert([randomLeaf()]);
      expect(await acceptable(r)).to.equal(true);
      expect(await verify({ ...p, root: await root() })).to.equal(Result.PROOF_INVALID);
      expect(await verify(p)).to.equal(Result.OK);
    });

    it("binds credDefFelt from the contract, so the proof fails on another cred def with the same root", async function () {
      f = await loadFixture(setup);
      reg = f.reg;
      const same = [randomLeaf(), randomLeaf()];
      await inOneBlock(async () => {
        for (const id of [f.credDefId, f.otherCredDefId]) {
          await reg.revocations.connect(f.issuerMember).insertLeaves(f.issuerOrg, id, same, { gasLimit: 10_000_000n });
        }
      });
      expect(await root(f.otherCredDefId)).to.equal(await root());
      const p = await accepted(reg.verifier, await root());
      expect(await verify(p)).to.equal(Result.OK);
      expect(await verify(p, f.otherCredDefId)).to.equal(Result.PROOF_INVALID);
      expect(await credDefFelt(f.otherCredDefId)).to.not.equal(await credDefFelt());
    });

    it("returns PROOF_INVALID when the verifier reverts", async function () {
      const p = await accepted(reg.verifier, await root());
      await reg.verifier.setReverts(true);
      expect(await verify(p)).to.equal(Result.PROOF_INVALID);
    });

    it("NOT_REVOCABLE, NO_REGISTRY and a missing cred def", async function () {
      const p = await accepted(reg.verifier, await root());
      expect(await verify(p, f.plainCredDefId)).to.equal(Result.NOT_REVOCABLE);
      expect(await verify(p, f.otherCredDefId)).to.equal(Result.NO_REGISTRY);
      const missing = uuidV4();
      await expect(verify(p, missing)).to.be.revertedWithCustomError(reg.credDefs, "CredDefNotFound").withArgs(f.issuerOrg, missing);
    });

    it("INPUT_OUT_OF_FIELD for any public input >= p or proof word >= q", async function () {
      const p = await accepted(reg.verifier, await root());
      for (const field of ["root", "nonce", "revealDigest", "presentationTag", "tagSalt"] as const) {
        expect(await verify({ ...p, [field]: P }), field).to.equal(Result.INPUT_OUT_OF_FIELD);
        expect(await verify({ ...p, [field]: (p[field] as bigint) + P })).to.equal(Result.INPUT_OUT_OF_FIELD);
      }
      for (let i = 0; i < 8; i++) {
        const proof = [...words];
        proof[i] = Q;
        expect(await verify({ ...p, proof }), `word ${i}`).to.equal(Result.INPUT_OUT_OF_FIELD);
        proof[i] = P;
        expect(await verify({ ...p, proof }), `word ${i} in [p, q)`).to.equal(Result.PROOF_INVALID);
      }
    });

    it("ROOT_NOT_ACCEPTED for a junk root and for a stale root after grace", async function () {
      const before = await root();
      const junk = await accepted(reg.verifier, before + 1n);
      expect(await verify(junk)).to.equal(Result.ROOT_NOT_ACCEPTED);
      const p = await accepted(reg.verifier, before);
      await revoke([0]);
      expect(await verify(p)).to.equal(Result.OK);
      await time.increase(GRACE_SECONDS + 1);
      expect(await verify(p)).to.equal(Result.ROOT_NOT_ACCEPTED);
      expect(await verify(await accepted(reg.verifier, await root()))).to.equal(Result.OK);
    });

    async function verifyAt(asOf: bigint | number, p: Proof): Promise<bigint> {
      return reg.revocations.verifyNonRevocationAt(f.issuerOrg, f.credDefId, asOf, p);
    }

    /// The root is checked before the proof, so a junk proof tells the two apart without a transaction that moves the clock.
    async function rootOk(r: bigint, asOf: bigint): Promise<boolean> {
      const result = await verifyAt(asOf, { proof: words, root: r, nonce, revealDigest, presentationTag, tagSalt });
      expect([Result.PROOF_INVALID, Result.ROOT_NOT_ACCEPTED]).to.include(result);
      return result === Result.PROOF_INVALID;
    }

    it("INVALID_AS_OF for zero, the head's own second and anything later", async function () {
      const p = await accepted(reg.verifier, await root());
      const head = await latestTimestamp();
      for (const asOf of [0n, BigInt(head), BigInt(head) + 1n, NOW, LIVE]) {
        expect(await verifyAt(asOf, p), String(asOf)).to.equal(Result.INVALID_AS_OF);
      }
      const q = await accepted(reg.verifier, await root(), f.credDefId, BigInt(head));
      expect(await verifyAt(head, q), "the next block makes it a past second").to.equal(Result.OK);
    });

    it("asOf is a public input: a now proof is not a dated proof, and one date is not another", async function () {
      await mine();
      const past = BigInt(await latestTimestamp()) - 1n;
      const now = await accepted(reg.verifier, await root());
      expect(await verify(now)).to.equal(Result.OK);
      expect(await verifyAt(past, now)).to.equal(Result.PROOF_INVALID);
      const dated = await accepted(reg.verifier, await root(), f.credDefId, past);
      expect(await verifyAt(past, dated)).to.equal(Result.OK);
      expect(await verifyAt(past - 1n, dated)).to.equal(Result.PROOF_INVALID);
      expect(await verify(dated)).to.equal(Result.PROOF_INVALID);
    });

    it("gives the other results of verifyNonRevocation too", async function () {
      await mine();
      const past = BigInt(await latestTimestamp()) - 1n;
      const p = await accepted(reg.verifier, await root(), f.credDefId, past);
      const at = (credDefId: string, q: Proof): Promise<bigint> =>
        reg.revocations.verifyNonRevocationAt(f.issuerOrg, credDefId, past, q);
      expect(await at(f.plainCredDefId, p)).to.equal(Result.NOT_REVOCABLE);
      expect(await at(f.otherCredDefId, p)).to.equal(Result.NO_REGISTRY);
      expect(await at(f.credDefId, { ...p, nonce: P })).to.equal(Result.INPUT_OUT_OF_FIELD);
      expect(await at(f.credDefId, { ...p, root: (p.root as bigint) + 1n })).to.equal(Result.ROOT_NOT_ACCEPTED);
    });

    it("an older root answers only for times before the revoke that ended its epoch, and only within the grace", async function () {
      const r0 = await root();
      await time.increase(100);
      await revoke([0]);
      const t1 = BigInt(await latestTimestamp());
      const r1 = await root();
      await time.increase(5);
      await revoke([1]);
      const t2 = BigInt(await latestTimestamp());
      await time.increase(10);
      expect(await acceptable(r0), "still fine for now").to.equal(true);
      expect(await rootOk(r0, t1 - 1n)).to.equal(true);
      expect(await rootOk(r0, t1)).to.equal(false);
      expect(await rootOk(r0, t2 - 1n)).to.equal(false);
      expect(await rootOk(r1, t1)).to.equal(true);
      expect(await rootOk(r1, t2 - 1n)).to.equal(true);
      expect(await rootOk(r1, t2)).to.equal(false);
      for (const asOf of [1n, t1 - 1n, t1, t2, t2 + 5n]) expect(await rootOk(await root(), asOf)).to.equal(true);
      await time.increaseTo(t1 + BigInt(GRACE_SECONDS) + 1n);
      expect(await rootOk(r0, t1 - 1n)).to.equal(false);
      expect(await rootOk(r1, t1)).to.equal(true);
    });

    it("property: root rule and circuit range together only ever answer what the list says about asOf", async function () {
      skipUnderCoverage(this);
      for (const seed of [3, 11, 29]) {
        f = await loadFixture(setup);
        reg = f.reg;
        tree = new PoseidonTree(hash);
        const rnd = mulberry32(seed);
        const write = reg.revocations.connect(f.issuerMember);
        const states: { root: bigint; entries: Entry[] }[] = [];
        const times = new Set<bigint>();
        let claims = 0;
        for (let step = 0; step < 16; step++) {
          let next = tree.entries.size;
          const ops: { leaves?: bigint[]; indices?: number[] }[] = Array.from({ length: rnd() < 0.4 ? 3 : 1 }, () => {
            if (next < 2 || rnd() < 0.5) {
              const leaves = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => randomLeaf());
              next += leaves.length;
              return { leaves };
            }
            return { indices: [rnd() < 0.4 ? next - 1 : Math.floor(rnd() * next)] };
          });
          const at = await inOneBlock(async () => {
            for (const op of ops) {
              if (op.leaves) await write.insertLeaves(f.issuerOrg, f.credDefId, op.leaves, { gasLimit: 30_000_000n });
              else await write.revoke(f.issuerOrg, f.credDefId, op.indices!, { gasLimit: 30_000_000n });
            }
          });
          for (const op of ops) {
            if (op.leaves) for (const leaf of op.leaves) tree.insert(tree.entries.size, leaf, at);
            else tree.revoke(op.indices![0], at);
            states.push({ root: tree.root(), entries: [...tree.entries.values()] });
          }
          expect(await root()).to.equal(tree.root());
          for (const t of [at - 1, at, at + 1]) times.add(BigInt(t));
          if (rnd() < 0.6) await time.increase(1 + Math.floor(rnd() * 40));

          const head = BigInt(await latestTimestamp());
          const truth = [...tree.entries.values()];
          for (const asOf of [...times].filter((t) => t < head).slice(-9)) {
            for (const state of states.slice(-12)) {
              const ok = await rootOk(state.root, asOf);
              const opens = (e: Entry): boolean => e.issuedAt <= asOf && asOf < e.revokedAt;
              state.entries.forEach((e, i) => {
                const claimed = ok && opens(e);
                if (claimed) expect(opens(truth[i]), `seed ${seed} step ${step} leaf ${i} asOf ${asOf}`).to.equal(true);
                if (claimed) claims++;
              });
              if (state.root === tree.root()) expect(ok).to.equal(true);
            }
          }
        }
        expect(claims).to.be.greaterThan(100);
      }
    });

    it("works while paused and for any cred def status, since VER-001 covers status", async function () {
      const p = await accepted(reg.verifier, await root());
      await reg.revocations.connect(reg.roles.pauser).pause();
      await reg.credDefs.connect(reg.roles.governance).setCredDefStatus(f.issuerOrg, f.credDefId, Status.REVOKED);
      expect(await verify(p)).to.equal(Result.OK);
    });

    it("a credential issued before its org is suspended still verifies, and reinstating restores issuance", async function () {
      const authorized = async (): Promise<boolean> => (await reg.credDefs.authorization(f.issuerOrg, f.credDefId)).authorized;
      const p = await accepted(reg.verifier, await root());
      expect(await authorized()).to.equal(true);
      expect(await verify(p)).to.equal(Result.OK);

      const orgs = reg.orgs.connect(reg.roles.governance);
      await orgs.setOrgStatus(f.issuerOrg, Status.SUSPENDED);
      const a = await reg.credDefs.authorization(f.issuerOrg, f.credDefId);
      expect(a.issuerOrg).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(true);
      expect(await verify(p)).to.equal(Result.OK);
      await expect(
        reg.revocations.connect(f.issuerMember).insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()]),
      ).to.be.revertedWithCustomError(reg.revocations, "OrgNotApproved").withArgs(f.issuerOrg);

      await revoke([1]);
      expect(await root()).to.equal(tree.root());
      const afterRevoke = await accepted(reg.verifier, await root());
      expect(await verify(afterRevoke)).to.equal(Result.OK);
      await time.increase(GRACE_SECONDS + 1);
      expect(await verify(p)).to.equal(Result.ROOT_NOT_ACCEPTED);
      expect(await authorized()).to.equal(true);

      await orgs.setOrgStatus(f.issuerOrg, Status.APPROVED);
      expect(await authorized()).to.equal(true);
      expect(await verify(afterRevoke)).to.equal(Result.OK);
      await insert([randomLeaf()]);
      expect(await root()).to.equal(tree.root());
    });

    it("a credential issued before its issuer DID is suspended still verifies, and inserts wait for reinstating", async function () {
      const p = await accepted(reg.verifier, await root());
      const dids = reg.dids.connect(reg.roles.governance);
      await dids.setDidStatus(f.issuerOrg, Status.SUSPENDED);
      const a = await reg.credDefs.authorization(f.issuerOrg, f.credDefId);
      expect(a.did).to.equal(Status.SUSPENDED);
      expect(a.authorized).to.equal(true);
      expect(await verify(p)).to.equal(Result.OK);
      await expect(
        reg.revocations.connect(f.issuerMember).insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()]),
      ).to.be.revertedWithCustomError(reg.revocations, "DidNotApproved").withArgs(f.issuerOrg);
      await revoke([2]);
      await dids.setDidStatus(f.issuerOrg, Status.APPROVED);
      await insert([randomLeaf()]);
      expect(await root()).to.equal(tree.root());
    });

    it("pins the circuit per tree: after setActiveCircuit(3) an old tree still uses verifier 2", async function () {
      const r = reg.revocations;
      const next = await deployMockVerifier(ethers.id("vkey 3"), false);
      await expect(r.connect(reg.roles.config).setVerifier(3, await next.getAddress()))
        .to.emit(r, "VerifierSet")
        .withArgs(3, await next.getAddress(), ethers.id("vkey 3"), false);
      await expect(r.connect(reg.roles.config).setActiveCircuit(3)).to.emit(r, "ActiveCircuitSet").withArgs(2, 3);
      expect(await r.activeCircuit()).to.equal(3n);

      const oldProof = await accepted(reg.verifier, await root());
      expect(await verify(oldProof)).to.equal(Result.OK);
      expect((await r.registryOf(f.issuerOrg, f.credDefId)).circuit).to.equal(2n);

      const tx = r.connect(f.issuerMember).insertLeaves(f.issuerOrg, f.otherCredDefId, [randomLeaf()]);
      await expect(tx).to.emit(r, "RevocationRegistryCreated").withArgs(credDefKey(f.issuerOrg, f.otherCredDefId), f.issuerOrg, f.otherCredDefId, 3);
      expect((await r.registryOf(f.issuerOrg, f.otherCredDefId)).circuit).to.equal(3n);
      const newProof = await accepted(reg.verifier, await root(f.otherCredDefId), f.otherCredDefId);
      expect(await verify(newProof, f.otherCredDefId)).to.equal(Result.PROOF_INVALID);
      await accepted(next, await root(f.otherCredDefId), f.otherCredDefId);
      expect(await verify(newProof, f.otherCredDefId)).to.equal(Result.OK);
      expect(await verify(oldProof)).to.equal(Result.PROOF_INVALID);
      await accepted(reg.verifier, await root());
      expect(await verify(oldProof)).to.equal(Result.OK);
    });
  });

  describe("dev proof fixture with KanonNrVerifierV2", function () {
    interface DevProof {
      vkeyHash: string;
      solidity: { proof: string[]; pub: string[] };
    }
    interface Dev {
      r: Registries["revocations"];
      real: KanonNrVerifierV2;
      admin: HardhatEthersSigner;
      org: string;
      credDefId: string;
      twin: string;
      proof: bigint[];
      pub: bigint[];
      p: Proof;
    }

    const { devProof, datedDevProof } = vectors as { devProof?: DevProof; datedDevProof?: DevProof };

    async function replay(r: Registries["revocations"], admin: HardhatEthersSigner, org: string, credDefIds: string[]): Promise<void> {
      const write = r.connect(admin);
      for (const step of STEPS) {
        await inOneBlock(async () => {
          for (const id of credDefIds) {
            if (step.op === "insert") await write.insertLeaves(org, id, step.leaves!.map(BigInt), { gasLimit: 10_000_000n });
            else await write.revoke(org, id, step.indices!, { gasLimit: 10_000_000n });
          }
        }, step.time);
      }
    }

    function unpack(fixture: DevProof): { proof: bigint[]; pub: bigint[]; p: Proof } {
      const pub = fixture.solidity.pub.map(BigInt);
      const proof = fixture.solidity.proof.map(BigInt);
      return { proof, pub, p: { proof, root: pub[0], nonce: pub[2], revealDigest: pub[3], presentationTag: pub[4], tagSalt: pub[5] } };
    }

    async function devSetup(): Promise<Dev> {
      const base = await setup();
      const reg = base.reg;
      const r = reg.revocations;
      const real = await ethers.deployContract("KanonNrVerifierV2");
      await r.connect(reg.roles.config).setVerifier(3, await real.getAddress());
      await r.connect(reg.roles.config).setActiveCircuit(3);

      const org = vectors.ids.issuerOrgId;
      const credDefId = vectors.ids.credDefUuid;
      const admin = base.outsider;
      await reg.orgs.connect(reg.roles.governance).registerOrg(org, admin.address, "Vector Org", ALL_CAPS, Status.APPROVED);
      await registerApprovedDid(reg, admin, org);
      const schemaId = uuidV4();
      await reg.schemas.connect(admin).registerOrgSchema(org, schemaId, "Vector", "1.0", vectors.slots.attrNames);
      await reg.credDefs.connect(admin).registerCredDef(org, credDefId, org, schemaId, "t", "0x01", vectors.ids.revRegUuid);
      const twin = uuidV4();
      await reg.credDefs.connect(admin).registerCredDef(org, twin, org, schemaId, "twin", "0x01", uuidV4());
      await replay(r, admin, org, [credDefId, twin]);

      const { proof, pub, p } = unpack(devProof!);
      return { r, real, admin, org, credDefId, twin, proof, pub, p };
    }

    let d: Dev;

    before(function () {
      if (!devProof) this.skip();
    });

    beforeEach(async function () {
      d = await loadFixture(devSetup);
    });

    function check(q: Proof, credDefId = d.credDefId): Promise<bigint> {
      return d.r.verifyNonRevocation(d.org, credDefId, q);
    }

    function verifyDirect(proof: bigint[], pub: bigint[]): Promise<boolean> {
      return d.real.verifyProof([proof[0], proof[1]], [[proof[2], proof[3]], [proof[4], proof[5]]], [proof[6], proof[7]], pub);
    }

    it("the fixture was proved under the compiled verifier's vkey", async function () {
      expect(await d.real.VKEY_HASH(), "devProof and KanonNrVerifierV2 come from different build.sh runs").to.equal(devProof!.vkeyHash);
      expect(await d.real.IS_DEV()).to.equal(true);
    });

    it("replaying tree.steps gives the proof's root and credDefFelt, and the proof verifies", async function () {
      const state = await d.r.registryOf(d.org, d.credDefId);
      expect(state.circuit).to.equal(3n);
      expect(state.root).to.equal(d.pub[0]);
      expect(state.revEpoch).to.equal(BigInt(STEPS[STEPS.length - 1].revEpoch));
      expect(await d.r.credDefFelt(d.org, d.credDefId)).to.equal(d.pub[1]);
      expect(await verifyDirect(d.proof, d.pub)).to.equal(true);
      expect(await check(d.p)).to.equal(Result.OK);
    });

    it("the verifier rejects each of the 7 public inputs tampered", async function () {
      for (let i = 0; i < 7; i++) {
        const pub = [...d.pub];
        pub[i] = (pub[i] + 1n) % P;
        expect(await verifyDirect(d.proof, pub), `public input ${i}`).to.equal(false);
      }
    });

    it("verifyNonRevocation gives PROOF_INVALID for each public input tampered", async function () {
      const olderRoot = BigInt(STEPS[STEPS.length - 2].root);
      expect(await d.r.isRootAcceptable(d.org, d.credDefId, olderRoot)).to.equal(true);
      expect(await check({ ...d.p, root: olderRoot }), "root").to.equal(Result.PROOF_INVALID);
      expect((await d.r.registryOf(d.org, d.twin)).root).to.equal(d.pub[0]);
      expect(await d.r.credDefFelt(d.org, d.twin)).to.not.equal(d.pub[1]);
      expect(await check(d.p, d.twin), "credDefFelt").to.equal(Result.PROOF_INVALID);
      for (const field of ["nonce", "revealDigest", "presentationTag", "tagSalt"] as const) {
        expect(await check({ ...d.p, [field]: (d.p[field] as bigint) + 1n }), field).to.equal(Result.PROOF_INVALID);
      }
      expect(await check({ ...d.p, nonce: d.p.tagSalt, tagSalt: d.p.nonce }), "nonce and tagSalt swapped").to.equal(Result.PROOF_INVALID);
      expect(await check(d.p)).to.equal(Result.OK);
    });

    it("verifyNonRevocation gives PROOF_INVALID for each proof word tampered", async function () {
      for (let i = 0; i < 8; i++) {
        const proof = [...d.proof];
        proof[i] += 1n;
        expect(await check({ ...d.p, proof }), `word ${i}`).to.equal(Result.PROOF_INVALID);
      }
    });

    it("an under-funded call reverts InsufficientVerifyGas instead of reading as PROOF_INVALID", async function () {
      const forged = [...d.proof];
      forged[6] ^= 1n;
      for (const gasLimit of [150_000n, 264_908n, 284_908n, 350_000n]) {
        await expect(d.r.verifyNonRevocation(d.org, d.credDefId, d.p, { gasLimit }), `valid at ${gasLimit}`).to.be.revertedWithCustomError(
          d.r,
          "InsufficientVerifyGas",
        );
        await expect(
          d.r.verifyNonRevocation(d.org, d.credDefId, { ...d.p, proof: forged }, { gasLimit }),
          `forged at ${gasLimit}`,
        ).to.be.revertedWithCustomError(d.r, "InsufficientVerifyGas");
      }
      const estimate = await d.r.verifyNonRevocation.estimateGas(d.org, d.credDefId, d.p);
      expect(await d.r.verifyNonRevocation(d.org, d.credDefId, d.p, { gasLimit: estimate })).to.equal(Result.OK);
      expect(await check(d.p)).to.equal(Result.OK);
      expect(await check({ ...d.p, proof: forged })).to.equal(Result.PROOF_INVALID);
      expect(await d.r.verifyNonRevocation(d.org, d.credDefId, { ...d.p, proof: forged }, { gasLimit: 500_000n })).to.equal(
        Result.PROOF_INVALID,
      );
    });

    it("a bulk revoke split 32 + 1, 5 s apart, keeps an unrevoked holder's proof OK for the grace period", async function () {
      const extra = Array.from({ length: 33 }, () => randomLeaf());
      const first = Number((await d.r.registryOf(d.org, d.credDefId)).nextIndex);
      await d.r.connect(d.admin).insertLeaves(d.org, d.credDefId, extra);
      expect(await check(d.p)).to.equal(Result.OK);
      const indices = extra.map((_, i) => first + i);
      await d.r.connect(d.admin).revoke(d.org, d.credDefId, indices.slice(0, MAX_REVOKE), { gasLimit: BLOCK_GAS });
      const t1 = await latestTimestamp();
      await time.increaseTo(t1 + 5);
      await d.r.connect(d.admin).revoke(d.org, d.credDefId, indices.slice(MAX_REVOKE), { gasLimit: BLOCK_GAS });
      expect((await d.r.entryAt(d.org, d.credDefId, vectors.presentation.leafIndex)).revokedAt).to.equal(LIVE);
      expect(await check(d.p)).to.equal(Result.OK);
      await time.increaseTo(t1 + GRACE_SECONDS);
      expect(await check(d.p)).to.equal(Result.OK);
      await time.increaseTo(t1 + GRACE_SECONDS + 1);
      expect(await check(d.p)).to.equal(Result.ROOT_NOT_ACCEPTED);
    });

    it("the proof stays OK through the grace period after its leaf is revoked, then is refused", async function () {
      await d.r.connect(d.admin).revoke(d.org, d.credDefId, [vectors.presentation.leafIndex]);
      expect(await check(d.p)).to.equal(Result.OK);
      await time.increase(GRACE_SECONDS + 1);
      expect(await check(d.p)).to.equal(Result.ROOT_NOT_ACCEPTED);
    });

    it("the dated proof of a credential revoked later holds for its own asOf only", async function () {
      const { p, pub, proof } = unpack(datedDevProof!);
      const asOf = BigInt(vectors.datedPresentation.asOf);
      const at = (t: bigint, q = p): Promise<bigint> => d.r.verifyNonRevocationAt(d.org, d.credDefId, t, q);
      const entry = await d.r.entryAt(d.org, d.credDefId, vectors.datedPresentation.leafIndex);
      expect(entry.issuedAt).to.be.lessThan(asOf);
      expect(entry.revokedAt).to.be.greaterThan(asOf).and.to.be.lessThan(LIVE);
      expect(pub[6]).to.equal(asOf);
      expect(await verifyDirect(proof, pub)).to.equal(true);
      expect(await at(asOf)).to.equal(Result.OK);
      expect(await check(p), "as a proof for now").to.equal(Result.PROOF_INVALID);
      for (const t of [asOf - 1n, asOf + 1n, entry.revokedAt, entry.issuedAt]) expect(await at(t), String(t)).to.equal(Result.PROOF_INVALID);
      expect(await at(asOf, d.p), "the now proof").to.equal(Result.PROOF_INVALID);
      for (const gasLimit of [150_000n, 350_000n]) {
        await expect(d.r.verifyNonRevocationAt(d.org, d.credDefId, asOf, p, { gasLimit })).to.be.revertedWithCustomError(
          d.r,
          "InsufficientVerifyGas",
        );
      }
    });
  });

  describe("config", function () {
    it("initialize wires the first verifier, the hasher and the grace period", async function () {
      const r = reg.revocations;
      expect(await r.verifierOf(CIRCUIT)).to.equal(await reg.verifier.getAddress());
      expect(await r.verifierOf(1)).to.equal(ethers.ZeroAddress);
      expect(await r.activeCircuit()).to.equal(BigInt(CIRCUIT));
      expect(await r.graceSeconds()).to.equal(BigInt(GRACE_SECONDS));
      const filter = r.filters.VerifierSet(CIRCUIT);
      const logs = await r.queryFilter(filter);
      expect(logs.length).to.equal(1);
      expect(logs[0].args.vkeyHash).to.equal(VKEY_HASH);
      expect(logs[0].args.isDev).to.equal(true);
    });

    it("setVerifier is CONFIG_ROLE, non-zero and write-once", async function () {
      const r = reg.revocations;
      const v = await deployMockVerifier();
      for (const caller of [reg.roles.admin, reg.roles.governance, f.issuerAdmin]) {
        await expect(r.connect(caller).setVerifier(3, await v.getAddress()))
          .to.be.revertedWithCustomError(r, "AccessControlUnauthorizedAccount")
          .withArgs(caller.address, await r.CONFIG_ROLE());
      }
      const cfg = r.connect(reg.roles.config);
      await expect(cfg.setVerifier(3, ethers.ZeroAddress)).to.be.revertedWithCustomError(r, "ZeroAddress");
      await expect(cfg.setVerifier(CIRCUIT, await v.getAddress())).to.be.revertedWithCustomError(r, "VerifierAlreadySet").withArgs(CIRCUIT);
      await cfg.setVerifier(3, await v.getAddress());
      await expect(cfg.setVerifier(3, await reg.verifier.getAddress()))
        .to.be.revertedWithCustomError(r, "VerifierAlreadySet")
        .withArgs(3);
      expect(await r.verifierOf(3)).to.equal(await v.getAddress());
    });

    it("refuses a dev verifier outside the dev chains, in initialize and setVerifier", async function () {
      const { chainId } = await ethers.provider.getNetwork();
      const dev = await deployMockVerifier(VKEY_HASH, true);
      const prod = await deployMockVerifier(VKEY_HASH, false);
      const factory = await ethers.getContractFactory("MockProductionChainRevocationRegistry");
      const deps = [
        await reg.orgs.getAddress(),
        await reg.dids.getAddress(),
        await reg.credDefs.getAddress(),
        await reg.hasher.getAddress(),
      ];
      const roles = {
        admin: reg.roles.admin.address,
        upgrader: reg.roles.upgrader.address,
        config: reg.roles.config.address,
        governance: reg.roles.governance.address,
        pauser: reg.roles.pauser.address,
      };
      await expect(upgrades.deployProxy(factory, [roles, ...deps, await dev.getAddress(), 60], { kind: "uups", unsafeAllow: ["missing-initializer"] }))
        .to.be.revertedWithCustomError(factory, "DevVerifierNotAllowed")
        .withArgs(CIRCUIT, chainId);
      const onProd = await upgrades.deployProxy(factory, [roles, ...deps, await prod.getAddress(), 60], {
        kind: "uups",
        unsafeAllow: ["missing-initializer"],
      });
      const asConfig = onProd.connect(reg.roles.config) as unknown as Registries["revocations"];
      await expect(asConfig.setVerifier(3, await dev.getAddress()))
        .to.be.revertedWithCustomError(asConfig, "DevVerifierNotAllowed")
        .withArgs(3, chainId);
      expect(await asConfig.verifierOf(3)).to.equal(ethers.ZeroAddress);
      await expect(asConfig.setActiveCircuit(3)).to.be.revertedWithCustomError(asConfig, "UnknownCircuit");
      await asConfig.setVerifier(3, await prod.getAddress());
      await expect(reg.revocations.connect(reg.roles.config).setVerifier(7, await dev.getAddress()))
        .to.emit(reg.revocations, "VerifierSet")
        .withArgs(7, await dev.getAddress(), VKEY_HASH, true);
    });

    it("setActiveCircuit is CONFIG_ROLE and needs a verifier", async function () {
      const r = reg.revocations;
      await expect(r.connect(reg.roles.governance).setActiveCircuit(CIRCUIT)).to.be.revertedWithCustomError(
        r,
        "AccessControlUnauthorizedAccount",
      );
      await expect(r.connect(reg.roles.config).setActiveCircuit(1)).to.be.revertedWithCustomError(r, "UnknownCircuit").withArgs(1);
    });

    it("setGraceSeconds is CONFIG_ROLE and 0..600", async function () {
      const r = reg.revocations;
      await expect(r.connect(reg.roles.governance).setGraceSeconds(10)).to.be.revertedWithCustomError(
        r,
        "AccessControlUnauthorizedAccount",
      );
      const cfg = r.connect(reg.roles.config);
      await expect(cfg.setGraceSeconds(601)).to.be.revertedWithCustomError(r, "InvalidGraceSeconds").withArgs(601);
      await expect(cfg.setGraceSeconds(600)).to.emit(r, "GraceSecondsSet").withArgs(GRACE_SECONDS, 600);
      await expect(cfg.setGraceSeconds(0)).to.emit(r, "GraceSecondsSet").withArgs(600, 0);
      expect(await r.graceSeconds()).to.equal(0n);
    });

    it("config writes and views are not pause gated", async function () {
      const r = reg.revocations;
      await insert([randomLeaf()]);
      await r.connect(reg.roles.pauser).pause();
      await r.connect(reg.roles.config).setGraceSeconds(30);
      await r.connect(reg.roles.config).setVerifier(3, await (await deployMockVerifier()).getAddress());
      await r.connect(reg.roles.config).setActiveCircuit(3);
      expect(await acceptable(await root())).to.equal(true);
      await r.chunk(f.issuerOrg, f.credDefId, 0);
    });
  });

  describe("views", function () {
    it("nodeAt checks the level, chunk checks the index", async function () {
      const r = reg.revocations;
      await insert([randomLeaf(), randomLeaf()]);
      await expect(r.nodeAt(f.issuerOrg, f.credDefId, DEPTH + 1, 0)).to.be.revertedWithCustomError(r, "InvalidLevel").withArgs(DEPTH + 1);
      expect(await r.nodeAt(f.issuerOrg, f.credDefId, DEPTH, 0)).to.equal(tree.root());
      expect(await r.nodeAt(f.issuerOrg, f.credDefId, DEPTH, 1)).to.equal(tree.zeros[DEPTH]);
      expect(await r.nodeAt(f.issuerOrg, f.credDefId, 0, 1)).to.equal(tree.node(0, 1));
      expect(await r.nodeAt(f.issuerOrg, f.credDefId, 1, 0)).to.equal(tree.node(1, 0));
      await expect(r.chunk(f.issuerOrg, f.credDefId, 2 ** 16))
        .to.be.revertedWithCustomError(r, "IndexOutOfRange")
        .withArgs(2 ** 16, 2 ** 16);
      expect([...(await r.entryAt(f.issuerOrg, f.credDefId, 2 ** 32 - 1))]).to.deep.equal([0n, 0n, 0n]);
    });
  });

  describe("gas", function () {
    it("MAX_INSERT leaves and MAX_REVOKE spread out indices each fit in 80M", async function () {
      skipUnderCoverage(this);
      const big = await insert(Array.from({ length: MAX_INSERT }, () => randomLeaf()));
      expect(big.gasUsed).to.be.lessThan(GAS_BUDGET);

      const spread = new PoseidonTree(hash);
      const stride = CAPACITY / MAX_REVOKE;
      for (let i = 0; i < MAX_REVOKE; i++) {
        await setNextIndex(f.otherCredDefId, i * stride);
        await insert([randomLeaf()], f.otherCredDefId, spread);
      }
      const indices = Array.from({ length: MAX_REVOKE }, (_, i) => i * stride);
      const worst = await revoke(indices, f.issuerMember, f.otherCredDefId, spread);
      expect(worst.gasUsed).to.be.lessThan(GAS_BUDGET);
      expect(await root(f.otherCredDefId)).to.equal(spread.root());

      const dense = await revoke(Array.from({ length: MAX_REVOKE }, (_, i) => i * 4));
      expect(dense.gasUsed).to.be.lessThan(GAS_BUDGET);
      expect(await root()).to.equal(tree.root());
      if (process.env.KANON_GAS_LOG) {
        console.log(`      insert ${MAX_INSERT}: ${big.gasUsed}, revoke ${MAX_REVOKE} spread: ${worst.gasUsed}, dense: ${dense.gasUsed}`);
        const call = await reg.revocations.chunk.estimateGas(f.issuerOrg, f.credDefId, 0);
        console.log(`      chunk 0: ${call}`);
      }
    });
  });

  describe("upgrades and storage", function () {
    it("only UPGRADER_ROLE upgrades and the tree survives", async function () {
      await insert([randomLeaf(), randomLeaf()]);
      await expectUpgradeOnlyByUpgrader("KanonRevocationRegistry", reg.revocations, reg.roles, reg.others[5]);
      expect(await root()).to.equal(tree.root());
      await insert([randomLeaf()]);
      expect(await root()).to.equal(tree.root());
    });

    it("never reads the undated registry's storage, so an upgraded old proxy refuses every write and check", async function () {
      const old = await upgrades.deployProxy(
        await ethers.getContractFactory("KanonDidRegistry"),
        [
          {
            admin: reg.roles.admin.address,
            upgrader: reg.roles.upgrader.address,
            config: reg.roles.config.address,
            governance: reg.roles.governance.address,
            pauser: reg.roles.pauser.address,
          },
          await reg.orgs.getAddress(),
        ],
        { kind: "uups" },
      );
      const dated = await ethers.getContractFactory("KanonRevocationRegistry");
      const implementation = await (await ethers.deployContract("KanonRevocationRegistry")).getAddress();
      await (old.connect(reg.roles.upgrader) as unknown as Registries["revocations"]).upgradeToAndCall(implementation, "0x");
      const r = dated.attach(await old.getAddress()) as unknown as Registries["revocations"];
      const write = r.connect(f.issuerMember);
      await expect(write.insertLeaves(f.issuerOrg, f.credDefId, [randomLeaf()])).to.be.reverted;
      await expect(write.revoke(f.issuerOrg, f.credDefId, [0])).to.be.reverted;
      const p: Proof = { proof: Array(8).fill(0n), root: 0n, nonce: 0n, revealDigest: 0n, presentationTag: 0n, tagSalt: 0n };
      await expect(r.verifyNonRevocation(f.issuerOrg, f.credDefId, p)).to.be.reverted;
      await expect(r.verifyNonRevocationAt(f.issuerOrg, f.credDefId, 1, p)).to.be.reverted;
    });

    it("uses the ERC-7201 slot with the documented layout", async function () {
      expect(STORAGE).to.equal("0xab7a48ed124c9da8dfbea957fdbc2e2cac6832e65d2f4a2682c27886efe61e00");
      const r = reg.revocations;
      expect(await storageAt(r, STORAGE)).to.equal(addressWord(await reg.orgs.getAddress()));
      expect(await storageAt(r, slotOffset(STORAGE, 1))).to.equal(addressWord(await reg.dids.getAddress()));
      expect(await storageAt(r, slotOffset(STORAGE, 2))).to.equal(addressWord(await reg.credDefs.getAddress()));
      const packed = BigInt(await storageAt(r, slotOffset(STORAGE, 3)));
      expect(packed & ((1n << 160n) - 1n)).to.equal(BigInt(await reg.hasher.getAddress()));
      expect((packed >> 160n) & ((1n << 64n) - 1n)).to.equal(BigInt(GRACE_SECONDS));
      expect(packed >> 224n).to.equal(BigInt(CIRCUIT));
      expect(BigInt(await storageAt(r, slotOffset(STORAGE, 5 + DEPTH)))).to.equal(BigInt(vectors.zeroRoot));
      await insert([randomLeaf()]);
      await setNextIndex(f.credDefId, 5);
      expect((await r.registryOf(f.issuerOrg, f.credDefId)).nextIndex).to.equal(5n);
    });
  });
});
