/// <reference path="../../../circom/v2/zk.d.ts" />
import { existsSync, readFileSync } from "fs";
import { join } from "path";

import { expect } from "chai";
import { buildPoseidon } from "circomlibjs";
import { keccak256 } from "ethers";
import * as snarkjs from "snarkjs";

import {
  BUILD,
  CIRCUIT,
  MANIFEST,
  Manifest,
  presentationInput,
  ROOT,
  sha256File,
  solidityCallData,
  VERIFIER,
  Vectors,
  VKEY,
} from "../../../circom/v2/tools";

// REVOCATION.md section 4 and section 11 step 1.
const SPEC_CIRCUIT_SHA256 = "d5ee08ff262e3376efdd54b48903f364017f703b0fcee0cf0cc4641fe7076136";
const R1CS_SHA256 = "78f61e049dd3daef6d5cd38d73fa87998b30cbb6d8576f72b087ea480a0dd5d8";
const CONSTRAINTS = 10272;
const WIRES = 10307;
const DEPTH = 24;
const I32 = 2n ** 31n;
const LIVE = 2n ** 64n - 1n;
const NOW = 2n ** 64n - 2n;
const F = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const SDK_VECTORS = join(ROOT, "../sdk/test/vectors/revocation-v2.json");
const VECTORS_FILE = existsSync(SDK_VECTORS) ? SDK_VECTORS : join(ROOT, "test/v2/vectors/revocation-v2.json");

// circom/v2/ci.sh proves with a throwaway zkey, since the dev zkey is not tracked. Proofs then verify against that
// zkey's own vkey, and only the checks that tie the tracked vkey to the dev zkey are skipped.
const THROWAWAY_ZKEY = process.env.KANON_CIRCUIT_THROWAWAY_ZKEY === "1";

const at = (template: string, line: number): RegExp => new RegExp(`template ${template}_\\d+ line: ${line}\\b`);
const LINE = {
  hits: at("Select", 48),
  isLe: at("Predicate", 65),
  predicate: at("Predicate", 81),
  range: at("Num2Bits", 38),
  issued: at("KanonNonRevocationV2", 142),
  live: at("KanonNonRevocationV2", 146),
  root: at("KanonNonRevocationV2", 157),
  maskBool: at("KanonNonRevocationV2", 162),
  revealDigest: at("KanonNonRevocationV2", 187),
  tag: at("KanonNonRevocationV2", 195),
};

type Input = snarkjs.CircuitInput;
type Triple = [number, number, bigint];

let H: (inputs: (bigint | number | string)[]) => bigint;
let zeros: bigint[];
let manifest: Manifest;
let vectors: Vectors;
let vkey: snarkjs.VerificationKey;
let proverVkey: snarkjs.VerificationKey;
let wasm: string;
let zkey: string;

interface Entry {
  leaf: bigint;
  issuedAt: bigint;
  revokedAt: bigint;
}

const hashEntry = (e: Entry): bigint => H([6, e.leaf, e.issuedAt + e.revokedAt * 2n ** 64n]);

function rootAndPath(nodes: bigint[], index: number): { root: bigint; path: bigint[] } {
  let level = nodes.slice();
  let i = index;
  const path: bigint[] = [];
  for (let l = 0; l < DEPTH; l++) {
    path.push(level[i ^ 1] ?? zeros[l]);
    const next: bigint[] = [];
    for (let k = 0; k < Math.max(1, Math.ceil(level.length / 2)); k++) {
      next.push(H([2, level[2 * k] ?? zeros[l], level[2 * k + 1] ?? zeros[l]]));
    }
    level = next;
    i >>= 1;
  }
  return { root: level[0], path };
}

function entriesAfterStep(step: number): Entry[] {
  const entries: Entry[] = [];
  for (const s of vectors.tree.steps.slice(0, step)) {
    const time = BigInt(s.time);
    if (s.op === "insert") for (const leaf of s.leaves ?? []) entries.push({ leaf: BigInt(leaf), issuedAt: time, revokedAt: LIVE });
    else for (const i of s.indices ?? []) if (entries[i].revokedAt === LIVE) entries[i].revokedAt = time;
  }
  return entries;
}

function digest(attrs: bigint[], mask: number[], triples: Triple[], maskNumOverride?: bigint): bigint {
  const num = maskNumOverride ?? mask.reduce((acc, b, i) => acc + BigInt(b) * (1n << BigInt(i)), 0n);
  const masked = attrs.map((a, i) => BigInt(mask[i]) * a);
  return H([5, num, H(masked), H(triples.flatMap((t) => [BigInt(t[0]), BigInt(t[1]), t[2]]))]);
}

interface Statement {
  holder: number;
  entries: Entry[];
  asOf?: bigint;
  mask: number[];
  triples: Triple[];
  nonce: bigint;
  tagSalt: bigint;
}

function statementInput(st: Statement): Input {
  const h = vectors.holders[st.holder];
  const attrs = h.attrs.map(BigInt);
  const { root, path } = rootAndPath(st.entries.map(hashEntry), h.index);
  const entry = st.entries[h.index];
  return {
    root,
    credDefFelt: vectors.credDefFelt.credDefFelt,
    nonce: st.nonce,
    revealDigest: digest(attrs, st.mask, st.triples),
    presentationTag: H([4, h.lsLo, h.lsHi, st.nonce, st.tagSalt]),
    tagSalt: st.tagSalt,
    asOf: st.asOf ?? NOW,
    issuedAt: entry.issuedAt,
    revokedAt: entry.revokedAt,
    lsLo: h.lsLo,
    lsHi: h.lsHi,
    blind: h.blind,
    attrs,
    revealMask: st.mask,
    predIndex: st.triples.map((t) => t[0]),
    predOp: st.triples.map((t) => t[1]),
    predThr: st.triples.map((t) => t[2]),
    leafIndex: h.index,
    pathElements: path,
  };
}

function withPredicates(base: Input, triples: Triple[]): Input {
  const attrs = (base.attrs as string[]).map(BigInt);
  return {
    ...base,
    revealDigest: digest(attrs, base.revealMask as number[], triples),
    predIndex: triples.map((t) => t[0]),
    predOp: triples.map((t) => t[1]),
    predThr: triples.map((t) => t[2]),
  };
}

async function witness(input: Input): Promise<void> {
  await snarkjs.wtns.calculate(input, wasm, { type: "mem" });
}

async function expectWitnessFailure(input: Input, where: RegExp): Promise<void> {
  let message = "";
  try {
    await witness(input);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message, "witness generation should fail").to.include("Assert Failed");
  expect(message).to.match(where);
}

const nameOf = (i: number): string => ["root", "credDefFelt", "nonce", "revealDigest", "presentationTag", "tagSalt", "asOf"][i];

describe("KNR-2 circuit kanon_nonrev_v2 (dev setup)", function (): void {
  this.timeout(600_000);

  let presentation: Input;
  let honest: { proof: snarkjs.Groth16Proof; publicSignals: string[] };

  before(async (): Promise<void> => {
    if (!existsSync(join(BUILD, "manifest.json"))) throw new Error("no build/circom/v2, run: bash circom/v2/build.sh");
    const poseidon = await buildPoseidon();
    H = (inputs): bigint => poseidon.F.toObject(poseidon(inputs.map((v) => BigInt(v))));
    zeros = [0n];
    for (let i = 1; i <= DEPTH; i++) zeros.push(H([2, zeros[i - 1], zeros[i - 1]]));
    manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest;
    vectors = JSON.parse(readFileSync(VECTORS_FILE, "utf8")) as Vectors;
    vkey = JSON.parse(readFileSync(VKEY, "utf8")) as snarkjs.VerificationKey;
    wasm = join(BUILD, manifest.files.wasm);
    zkey = join(BUILD, manifest.files.zkey);
    proverVkey = THROWAWAY_ZKEY ? await snarkjs.zKey.exportVerificationKey(zkey) : vkey;
    presentation = presentationInput(vectors);
    honest = await snarkjs.groth16.fullProve(presentation, wasm, zkey);
  });

  describe("build pins", (): void => {
    it("uses the spec source file", (): void => {
      expect(sha256File(CIRCUIT)).to.equal(SPEC_CIRCUIT_SHA256);
      expect(manifest.circomSha256).to.equal(SPEC_CIRCUIT_SHA256);
    });

    it("compiles to the pinned r1cs with 10,272 constraints", async (): Promise<void> => {
      const r1cs = join(BUILD, manifest.files.r1cs);
      expect(sha256File(r1cs)).to.equal(R1CS_SHA256);
      expect(manifest.r1csSha256).to.equal(R1CS_SHA256);
      const info = await snarkjs.r1cs.info(r1cs);
      expect(info.nConstraints).to.equal(CONSTRAINTS);
      expect(info.nVars).to.equal(WIRES);
      expect(info.nPubInputs).to.equal(7);
      expect(info.nPrvInputs).to.equal(68);
      expect(info.nOutputs).to.equal(0);
    });

    it("matches the manifest, the tracked vkey and the generated verifier", async (): Promise<void> => {
      expect(manifest.dev).to.equal(true);
      expect(sha256File(wasm)).to.equal(manifest.wasmSha256);
      expect(keccak256(readFileSync(VKEY))).to.equal(manifest.vkeyHash);
      if (!THROWAWAY_ZKEY) {
        expect(sha256File(zkey)).to.equal(manifest.zkeySha256);
        expect(await snarkjs.zKey.exportVerificationKey(zkey)).to.deep.equal(vkey);
      }

      const sol = readFileSync(VERIFIER, "utf8");
      expect(sol).to.include("pragma solidity 0.8.24;");
      expect(sol).to.include("contract KanonNrVerifierV2 is IKanonNrVerifier {");
      expect(sol).to.include(`bytes32 public constant override VKEY_HASH = ${manifest.vkeyHash};`);
      expect(sol).to.include("bool public constant override IS_DEV = true;");
      expect(sol).to.include("uint[7] calldata _pubSignals");
      const ic = vkey.IC as string[][];
      expect(ic).to.have.length(8);
      for (const [x, y] of ic) expect(sol).to.include(x).and.to.include(y);
      const delta = vkey.vk_delta_2 as string[][];
      for (const v of delta.flat()) expect(sol).to.include(v);
    });
  });

  describe("honest proofs", (): void => {
    it("verifies and pins the public signal order", async (): Promise<void> => {
      const pr = vectors.presentation;
      expect(honest.publicSignals).to.deep.equal([
        vectors.tree.final.root,
        vectors.credDefFelt.credDefFelt,
        pr.nonce,
        pr.revealDigest,
        pr.presentationTag,
        pr.tagSalt,
        NOW.toString(),
      ]);
      expect(honest.publicSignals).to.deep.equal(pr.publicSignals);
      expect(await snarkjs.groth16.verify(proverVkey, honest.publicSignals, honest.proof)).to.equal(true);
    });

    for (const [fixtureName, name] of [["devProof", "presentation"], ["datedDevProof", "datedPresentation"]] as const) {
      it(`the ${fixtureName} fixture verifies against the tracked vkey`, async (): Promise<void> => {
        const fixture = vectors[fixtureName];
        if (!fixture) throw new Error(`the vectors have no ${fixtureName}, run: bash circom/v2/build.sh`);
        expect(fixture.vkeyHash).to.equal(manifest.vkeyHash);
        expect(fixture.zkeySha256).to.equal(manifest.zkeySha256);
        expect(fixture.vkey).to.deep.equal(vkey);
        expect(fixture.publicSignals).to.deep.equal(vectors[name].publicSignals);
        expect(await snarkjs.groth16.verify(vkey, fixture.publicSignals, fixture.proof)).to.equal(true);
        expect(fixture.solidity).to.deep.equal(await solidityCallData(fixture.proof, fixture.publicSignals));
      });
    }

    it("B still proves after A is revoked", async (): Promise<void> => {
      const final = entriesAfterStep(8);
      expect(final[1].revokedAt).to.not.equal(LIVE);
      expect(rootAndPath(final.map(hashEntry), 0).root.toString()).to.equal(vectors.tree.final.root);
      const mask = Array<number>(16).fill(0);
      mask[0] = 1;
      const input = statementInput({ holder: 0, entries: final, mask, triples: [[0, 0, 0n], [0, 0, 0n]], nonce: 77n, tagSalt: 99n });
      const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, wasm, zkey);
      expect(publicSignals[0]).to.equal(vectors.tree.final.root);
      expect(await snarkjs.groth16.verify(proverVkey, publicSignals, proof)).to.equal(true);
    });

    for (let i = 0; i < 7; i++) {
      it(`rejects the honest proof with ${nameOf(i)} changed`, async (): Promise<void> => {
        const pub = honest.publicSignals.slice();
        pub[i] = (BigInt(pub[i]) + 1n).toString();
        expect(await snarkjs.groth16.verify(proverVkey, pub, honest.proof)).to.equal(false);
      });
    }

    it("rejects the honest proof with nonce and tagSalt swapped", async (): Promise<void> => {
      const pub = honest.publicSignals.slice();
      [pub[2], pub[5]] = [pub[5], pub[2]];
      expect(await snarkjs.groth16.verify(proverVkey, pub, honest.proof)).to.equal(false);
    });
  });

  describe("binding attack (A revoked, B live)", (): void => {
    const A = 1;

    it("A's link secret with B's leaf and path fails witness generation", async (): Promise<void> => {
      const a = vectors.holders[A];
      const input: Input = {
        ...presentation,
        lsLo: a.lsLo,
        lsHi: a.lsHi,
        presentationTag: H([4, a.lsLo, a.lsHi, presentation.nonce as string, presentation.tagSalt as string]),
      };
      await expectWitnessFailure(input, LINE.root);
    });

    it("B's attributes with A's secret and blind fail witness generation", async (): Promise<void> => {
      const a = vectors.holders[A];
      const input: Input = {
        ...presentation,
        lsLo: a.lsLo,
        lsHi: a.lsHi,
        blind: a.blind,
        presentationTag: H([4, a.lsLo, a.lsHi, presentation.nonce as string, presentation.tagSalt as string]),
      };
      await expectWitnessFailure(input, LINE.root);
    });

    it("control: B's own input passes witness generation", async (): Promise<void> => {
      await witness(presentation);
    });
  });

  describe("revealed statement and predicates", (): void => {
    it("fails on a wrong revealDigest", async (): Promise<void> => {
      await expectWitnessFailure({ ...presentation, revealDigest: (BigInt(presentation.revealDigest as string) + 1n).toString() }, LINE.revealDigest);
    });

    it("fails on a digest with a mask bit outside the 16 slots", async (): Promise<void> => {
      const attrs = (presentation.attrs as string[]).map(BigInt);
      const mask = presentation.revealMask as number[];
      const triples = vectors.presentation.predicateTriples.map((t): Triple => [t[0], t[1], BigInt(t[2])]);
      const maskNum = mask.reduce((acc, b, i) => acc + (BigInt(b) << BigInt(i)), 0n) + (1n << 16n);
      await expectWitnessFailure({ ...presentation, revealDigest: digest(attrs, mask, triples, maskNum) }, LINE.revealDigest);
    });

    it("fails on a non-boolean mask entry", async (): Promise<void> => {
      const mask = (presentation.revealMask as number[]).slice();
      mask[2] = 2;
      const attrs = (presentation.attrs as string[]).map(BigInt);
      const triples = vectors.presentation.predicateTriples.map((t): Triple => [t[0], t[1], BigInt(t[2])]);
      await expectWitnessFailure({ ...presentation, revealMask: mask, revealDigest: digest(attrs, mask, triples) }, LINE.maskBool);
    });

    it("fails on a predicate over a hashed attribute", async (): Promise<void> => {
      await expectWitnessFailure(withPredicates(presentation, [[0, 1, 0n], [0, 0, 0n]]), LINE.range);
    });

    it("fails on a false GE predicate", async (): Promise<void> => {
      await expectWitnessFailure(withPredicates(presentation, [[2, 1, 351n + I32], [0, 0, 0n]]), LINE.predicate);
    });

    it("fails on a false LE predicate", async (): Promise<void> => {
      await expectWitnessFailure(withPredicates(presentation, [[3, 2, 2025n + I32], [0, 0, 0n]]), LINE.predicate);
    });

    it("control: the boundary values pass", async (): Promise<void> => {
      await witness(withPredicates(presentation, [[2, 1, 350n + I32], [3, 2, 2026n + I32]]));
    });

    it("fails on a predicate index outside 0..15", async (): Promise<void> => {
      await expectWitnessFailure(withPredicates(presentation, [[16, 1, 0n], [0, 0, 0n]]), LINE.hits);
    });

    it("fails on an unknown predicate op", async (): Promise<void> => {
      await expectWitnessFailure(withPredicates(presentation, [[2, 3, 0n], [0, 0, 0n]]), LINE.isLe);
    });
  });

  describe("presentation tag", (): void => {
    it("fails on a wrong tag", async (): Promise<void> => {
      await expectWitnessFailure({ ...presentation, presentationTag: "1" }, LINE.tag);
    });

    it("fails on a swapped salt", async (): Promise<void> => {
      await expectWitnessFailure({ ...presentation, tagSalt: (BigInt(presentation.tagSalt as string) + 1n).toString() }, LINE.tag);
    });

    it("fails on a swapped nonce", async (): Promise<void> => {
      await expectWitnessFailure({ ...presentation, nonce: (BigInt(presentation.nonce as string) + 1n).toString() }, LINE.tag);
    });
  });

  describe("dates", (): void => {
    const A = 1;
    const mask = Array<number>(16).fill(0);
    const none: Triple[] = [[0, 0, 0n], [0, 0, 0n]];
    const base = { mask, triples: none, nonce: 5n, tagSalt: 6n };
    const at = (entries: Entry[], asOf: bigint, holder = A): Input => statementInput({ ...base, holder, entries, asOf });

    it("a revoked entry opens for exactly issuedAt <= asOf < revokedAt, and never for NOW", async (): Promise<void> => {
      const entries = entriesAfterStep(8);
      const { issuedAt, revokedAt } = entries[A];
      for (const asOf of [issuedAt, revokedAt - 1n]) await witness(at(entries, asOf));
      for (const asOf of [0n, issuedAt - 1n]) await expectWitnessFailure(at(entries, asOf), LINE.issued);
      for (const asOf of [revokedAt, NOW, LIVE]) await expectWitnessFailure(at(entries, asOf), LINE.live);
    });

    it("a live entry opens for every asOf from issuedAt to NOW, and not for LIVE", async (): Promise<void> => {
      const entries = entriesAfterStep(8);
      const { issuedAt } = entries[0];
      for (const asOf of [issuedAt, issuedAt + 1n, NOW]) await witness(at(entries, asOf, 0));
      await expectWitnessFailure(at(entries, issuedAt - 1n, 0), LINE.issued);
      await expectWitnessFailure(at(entries, LIVE, 0), LINE.live);
    });

    it("an entry inserted and revoked in one block opens for no asOf", async (): Promise<void> => {
      const entries = entriesAfterStep(8);
      const t = entries[A].issuedAt;
      entries[A].revokedAt = t;
      await expectWitnessFailure(at(entries, t - 1n), LINE.issued);
      await expectWitnessFailure(at(entries, t), LINE.live);
      await expectWitnessFailure(at(entries, t + 1n), LINE.live);
    });

    it("the same entry opens the root from before its revoke for NOW", async (): Promise<void> => {
      const input = at(entriesAfterStep(6), NOW);
      expect(input.root.toString()).to.equal(vectors.tree.steps[5].root);
      await witness(input);
    });

    it("other dates than the recorded ones do not open the root", async (): Promise<void> => {
      const entries = entriesAfterStep(8);
      const { issuedAt } = entries[A];
      const honestInput = at(entries, issuedAt);
      await expectWitnessFailure({ ...honestInput, revokedAt: LIVE, asOf: NOW }, LINE.root);
      await expectWitnessFailure({ ...honestInput, issuedAt: issuedAt - 1n, asOf: issuedAt - 1n }, LINE.root);
    });

    it("no other split of the packed dates opens, modulo 2^64 or the field", async (): Promise<void> => {
      const entries = entriesAfterStep(8);
      const { issuedAt, revokedAt } = entries[A];
      const honestInput = at(entries, issuedAt);
      const shift = 2n ** 64n;
      const inverse = ((): bigint => {
        let [r0, r1, t0, t1] = [F, shift, 0n, 1n];
        while (r1 !== 0n) {
          const q = r0 / r1;
          [r0, r1, t0, t1] = [r1, r0 - q * r1, t1, t0 - q * t1];
        }
        return ((t0 % F) + F) % F;
      })();
      const aliases: [bigint, bigint][] = [
        [issuedAt + shift, revokedAt - 1n],
        [issuedAt + revokedAt * shift, 0n],
        [F - shift + issuedAt, revokedAt + 1n],
        [0n, (revokedAt + issuedAt * inverse) % F],
      ];
      for (const [i, r] of aliases) {
        expect((i + r * shift) % F).to.equal((issuedAt + revokedAt * shift) % F);
        await expectWitnessFailure({ ...honestInput, issuedAt: i, revokedAt: r }, LINE.range);
      }
    });

    it("an asOf at or above 2^64 is out of range", async (): Promise<void> => {
      const entries = entriesAfterStep(8);
      for (const asOf of [2n ** 64n, F - 1n]) await expectWitnessFailure(at(entries, asOf, 0), LINE.range);
    });

    it("an old format leaf, a node or an empty slot is not an entry", async (): Promise<void> => {
      const raw = entriesAfterStep(4).map((e) => e.leaf);
      const undated = rootAndPath(raw, A);
      const honestInput = at(entriesAfterStep(4), NOW);
      await expectWitnessFailure({ ...honestInput, root: undated.root, pathElements: undated.path }, LINE.root);
      await expectWitnessFailure({ ...honestInput, leafIndex: 7, pathElements: rootAndPath(entriesAfterStep(4).map(hashEntry), 7).path }, LINE.root);
    });

    it("a dated proof only verifies for its own asOf", async (): Promise<void> => {
      const entries = entriesAfterStep(8);
      const asOf = entries[A].revokedAt - 1n;
      const { proof, publicSignals } = await snarkjs.groth16.fullProve(at(entries, asOf), wasm, zkey);
      expect(publicSignals[6]).to.equal(asOf.toString());
      expect(await snarkjs.groth16.verify(proverVkey, publicSignals, proof)).to.equal(true);
      for (const other of [NOW, asOf - 1n, asOf + 1n, entries[A].revokedAt]) {
        expect(await snarkjs.groth16.verify(proverVkey, [...publicSignals.slice(0, 6), other.toString()], proof)).to.equal(false);
      }
    });
  });

  describe("unlinkability (NFR-007)", (): void => {
    it("two presentations of one credential share only the tree state, the cred def, the revealed statement and the moment asked about", async (): Promise<void> => {
      const final = entriesAfterStep(8);
      const mask = Array<number>(16).fill(0);
      const none: Triple[] = [[0, 0, 0n], [0, 0, 0n]];
      const prove = (nonce: bigint, tagSalt: bigint): Promise<{ proof: snarkjs.Groth16Proof; publicSignals: string[] }> =>
        snarkjs.groth16.fullProve(statementInput({ holder: 0, entries: final, mask, triples: none, nonce, tagSalt }), wasm, zkey);
      const one = await prove(11n, 12n);
      const two = await prove(21n, 22n);
      const shared = one.publicSignals.map((v, i) => (v === two.publicSignals[i] ? nameOf(i) : null)).filter((n) => n !== null);
      expect(shared).to.deep.equal(["root", "credDefFelt", "revealDigest", "asOf"]);
      const otherHolder = vectors.holders[1].attrs.map(BigInt);
      expect(one.publicSignals[3]).to.equal(digest(otherHolder, mask, none).toString());
      expect(one.proof.pi_a).to.not.deep.equal(two.proof.pi_a);
      expect(await snarkjs.groth16.verify(proverVkey, two.publicSignals, two.proof)).to.equal(true);
    });
  });
});
