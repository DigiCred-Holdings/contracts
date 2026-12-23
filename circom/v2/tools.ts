/// <reference path="./zk.d.ts" />
import { createHash } from "crypto";
import { readFileSync, renameSync, writeFileSync } from "fs";
import { join, resolve } from "path";

import { keccak256 } from "ethers";
import * as snarkjs from "snarkjs";

export const NAME = "kanon_nonrev_v2";
export const ROOT = resolve(__dirname, "../..");
export const CIRCUIT = join(ROOT, "circom/v2", `${NAME}.circom`);
export const MANIFEST = join(ROOT, "circom/v2/manifest.json");
export const VKEY = join(ROOT, "circom/v2", `${NAME}_DEV.vkey.json`);
export const VERIFIER = join(ROOT, "contracts/v2/verifiers/KanonNrVerifierV2.sol");
export const BUILD = process.env.KANON_CIRCUIT_BUILD ?? join(ROOT, "build/circom/v2");

export interface Manifest {
  circuit: string;
  circuitId: number;
  dev: boolean;
  vkeyHash: string;
  zkeySha256: string;
  wasmSha256: string;
  r1csSha256: string;
  circomSha256: string;
  files: { zkey: string; wasm: string; r1cs: string; vkey: string };
  compiler: string;
  snarkjs: string;
  constraints: number;
  wires: number;
  publicInputs: number;
  privateInputs: number;
}

export interface DevProof {
  description: string;
  circuitId: number;
  dev: boolean;
  vkeyHash: string;
  zkeySha256: string;
  holderIndex: number;
  leafIndex: number;
  publicSignals: string[];
  proof: snarkjs.Groth16Proof;
  solidity: { proof: string[]; pub: string[] };
  vkey: snarkjs.VerificationKey;
}

interface Holder {
  index: number;
  lsLo: string;
  lsHi: string;
  blind: string;
  attrs: string[];
}

interface EntryPath {
  index: number;
  leaf: string;
  issuedAt: string;
  revokedAt: string;
  pathElements: string[];
}

export interface Presentation {
  holderIndex: number;
  leafIndex: number;
  asOf: string;
  revealMask: number[];
  predicateTriples: [number, number, string][];
  revealDigest: string;
  nonce: string;
  tagSalt: string;
  presentationTag: string;
  publicSignals: string[];
}

export interface Vectors {
  credDefFelt: { credDefFelt: string };
  holders: Holder[];
  tree: {
    steps: { op: string; time: number; root: string; leaves?: string[]; indices?: number[] }[];
    final: { root: string; livePaths: EntryPath[]; revokedPaths: EntryPath[] };
  };
  presentation: Presentation;
  datedPresentation: Presentation;
  devProof?: DevProof;
  datedDevProof?: DevProof;
}

export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function replaceOnce(src: string, from: string, to: string): string {
  const parts = src.split(from);
  if (parts.length !== 2) throw new Error(`verifier template changed: expected one "${from}", got ${parts.length - 1}`);
  return parts.join(to);
}

export function patchVerifier(generated: string, vkeyHash: string, isDev: boolean): string {
  let src = replaceOnce(
    generated,
    "pragma solidity >=0.7.0 <0.9.0;",
    'pragma solidity 0.8.24;\n\nimport {IKanonNrVerifier} from "../interfaces/IKanonNrVerifier.sol";\n\n/* solhint-disable */',
  );
  src = replaceOnce(
    src,
    "contract Groth16Verifier {",
    `contract KanonNrVerifierV2 is IKanonNrVerifier {\n    bytes32 public constant override VKEY_HASH = ${vkeyHash};\n    bool public constant override IS_DEV = ${isDev};\n`,
  );
  src = replaceOnce(src, "calldata _pubSignals) public view returns (bool)", "calldata _pubSignals) public view override returns (bool)");
  return src;
}

function writeAtomic(file: string, data: string): void {
  writeFileSync(`${file}.tmp`, data);
  renameSync(`${file}.tmp`, file);
}

async function finalize(out: string): Promise<void> {
  const vkeyBytes = readFileSync(join(out, `${NAME}_DEV.vkey.json`));
  const vkeyHash = keccak256(vkeyBytes);
  const generated = readFileSync(join(out, "Groth16Verifier.sol"), "utf8");
  writeFileSync(VKEY, vkeyBytes);
  writeAtomic(VERIFIER, patchVerifier(generated, vkeyHash, true));

  const r1cs = join(out, `${NAME}.r1cs`);
  const info = await snarkjs.r1cs.info(r1cs);
  const snarkjsVersion = (JSON.parse(readFileSync(join(ROOT, "node_modules/snarkjs/package.json"), "utf8")) as { version: string })
    .version;
  const manifest: Manifest = {
    circuit: NAME,
    circuitId: 2,
    dev: true,
    vkeyHash,
    zkeySha256: sha256File(join(out, `${NAME}_DEV.zkey`)),
    wasmSha256: sha256File(join(out, `${NAME}_js/${NAME}.wasm`)),
    r1csSha256: sha256File(r1cs),
    circomSha256: sha256File(CIRCUIT),
    files: { zkey: `${NAME}_DEV.zkey`, wasm: `${NAME}_js/${NAME}.wasm`, r1cs: `${NAME}.r1cs`, vkey: `${NAME}_DEV.vkey.json` },
    compiler: "circom2@0.2.23 (circom 2.2.3) --O2",
    snarkjs: snarkjsVersion,
    constraints: info.nConstraints,
    wires: info.nVars,
    publicInputs: info.nPubInputs,
    privateInputs: info.nPrvInputs,
  };
  const json = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(MANIFEST, json);
  writeFileSync(join(out, "manifest.json"), json);
}

export function presentationInput(v: Vectors, pr: Presentation = v.presentation): snarkjs.CircuitInput {
  const holder = v.holders[pr.holderIndex];
  const path = [...v.tree.final.livePaths, ...v.tree.final.revokedPaths].find((p) => p.index === pr.leafIndex);
  if (!path) throw new Error(`no path for leaf ${pr.leafIndex}`);
  return {
    root: v.tree.final.root,
    credDefFelt: v.credDefFelt.credDefFelt,
    nonce: pr.nonce,
    revealDigest: pr.revealDigest,
    presentationTag: pr.presentationTag,
    tagSalt: pr.tagSalt,
    asOf: pr.asOf,
    issuedAt: path.issuedAt,
    revokedAt: path.revokedAt,
    lsLo: holder.lsLo,
    lsHi: holder.lsHi,
    blind: holder.blind,
    attrs: holder.attrs,
    revealMask: pr.revealMask,
    predIndex: pr.predicateTriples.map((t) => t[0]),
    predOp: pr.predicateTriples.map((t) => t[1]),
    predThr: pr.predicateTriples.map((t) => t[2]),
    leafIndex: pr.leafIndex,
    pathElements: path.pathElements,
  };
}

export async function solidityCallData(proof: snarkjs.Groth16Proof, pub: string[]): Promise<{ proof: string[]; pub: string[] }> {
  const raw = JSON.parse(`[${await snarkjs.groth16.exportSolidityCallData(proof, pub)}]`) as [
    string[],
    string[][],
    string[],
    string[],
  ];
  const dec = (h: string): string => BigInt(h).toString();
  return { proof: [...raw[0], ...raw[1].flat(), ...raw[2]].map(dec), pub: raw[3].map(dec) };
}

async function prove(out: string, vectors: Vectors, pr: Presentation, description: string): Promise<DevProof> {
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
  const vkey = JSON.parse(readFileSync(join(out, manifest.files.vkey), "utf8")) as snarkjs.VerificationKey;
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(
    presentationInput(vectors, pr),
    join(out, manifest.files.wasm),
    join(out, manifest.files.zkey),
  );
  if (JSON.stringify(publicSignals) !== JSON.stringify(pr.publicSignals)) {
    throw new Error("public signals differ from the vectors");
  }
  if (!(await snarkjs.groth16.verify(vkey, publicSignals, proof))) throw new Error("fixture proof does not verify");
  return {
    description: `${description} Written by contracts/circom/v2/build.sh. Valid only for the dev verifier with this vkeyHash. solidity.proof is [a0, a1, b00, b01, b10, b11, c0, c1].`,
    circuitId: manifest.circuitId,
    dev: manifest.dev,
    vkeyHash: manifest.vkeyHash,
    zkeySha256: manifest.zkeySha256,
    holderIndex: pr.holderIndex,
    leafIndex: pr.leafIndex,
    publicSignals,
    proof,
    solidity: await solidityCallData(proof, publicSignals),
    vkey,
  };
}

async function fixture(out: string, vectorsFile: string): Promise<void> {
  const vectors = JSON.parse(readFileSync(vectorsFile, "utf8")) as Vectors;
  const devProof = await prove(
    out,
    vectors,
    vectors.presentation,
    "Dev Groth16 proof for presentation (holder and leaf 5 under tree.final.root, asOf NOW).",
  );
  const datedDevProof = await prove(
    out,
    vectors,
    vectors.datedPresentation,
    "Dev Groth16 proof for datedPresentation (holder and leaf 1, revoked after asOf).",
  );
  writeAtomic(vectorsFile, JSON.stringify({ ...vectors, devProof, datedDevProof }, null, 2) + "\n");
}

export function pinnedCircuitSource(manifest: Manifest, vkeyText: string): string {
  const circuit = {
    circuitId: manifest.circuitId,
    dev: manifest.dev,
    vkeyHash: manifest.vkeyHash,
    zkeySha256: manifest.zkeySha256,
    wasmSha256: manifest.wasmSha256,
    files: { wasm: manifest.files.wasm, zkey: manifest.files.zkey },
    vkey: vkeyText,
  };
  return [
    "// Generated by contracts/circom/v2/build.sh (tools.ts pin). Do not edit: wallets trust only these hashes.",
    'import type { KanonPinnedCircuit } from "./prover";',
    "",
    `export const KANON_PINNED_CIRCUITS: readonly KanonPinnedCircuit[] = [${JSON.stringify(circuit, null, 2)}];`,
    "",
  ].join("\n");
}

function pin(out: string, target: string): void {
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")) as Manifest;
  const vkeyText = readFileSync(join(out, manifest.files.vkey), "utf8");
  if (keccak256(Buffer.from(vkeyText, "utf8")) !== manifest.vkeyHash) throw new Error("vkey.json does not hash to the manifest vkeyHash");
  writeAtomic(target, pinnedCircuitSource(manifest, vkeyText));
}

async function main(argv: string[]): Promise<void> {
  const [cmd, out, target] = argv;
  if (cmd === "finalize" && out) await finalize(out);
  else if (cmd === "fixture" && out && target) await fixture(out, target);
  else if (cmd === "pin" && out && target) pin(out, target);
  else throw new Error("usage: tools.ts finalize <buildDir> | fixture <buildDir> <vectors.json> | pin <buildDir> <circuits.ts>");
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (): never => process.exit(0),
    (err: unknown): never => {
      console.error(err);
      process.exit(1);
    },
  );
}
