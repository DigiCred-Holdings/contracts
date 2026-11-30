import vectors from "./vectors/revocation-v2.json";

interface Poseidon {
  (inputs: bigint[]): Uint8Array;
  F: { toObject(v: Uint8Array): bigint };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildPoseidon } = require("circomlibjs") as { buildPoseidon: () => Promise<Poseidon> };

export const P = BigInt(vectors.constants.p);
export const Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
export const DEPTH = vectors.constants.depth;
export const NODE_TAG = BigInt(vectors.constants.tags.NODE_TAG);
export const CHUNK_BITS = vectors.constants.chunkBits;

export type Hash3 = (a: bigint, b: bigint, c: bigint) => bigint;

let cached: Hash3 | undefined;

export async function poseidon3(): Promise<Hash3> {
  if (!cached) {
    const p = await buildPoseidon();
    cached = (a: bigint, b: bigint, c: bigint): bigint => p.F.toObject(p([a, b, c]));
  }
  return cached;
}

/// Sparse depth 24 tree with the KNR-2 node rule Poseidon(NODE_TAG, left, right), built off chain.
export class PoseidonTree {
  readonly zeros: bigint[];
  private readonly levels: Map<number, bigint>[];

  constructor(private readonly hash: Hash3) {
    this.zeros = [0n];
    for (let i = 1; i <= DEPTH; i++) this.zeros.push(hash(NODE_TAG, this.zeros[i - 1], this.zeros[i - 1]));
    this.levels = Array.from({ length: DEPTH + 1 }, () => new Map<number, bigint>());
  }

  node(level: number, index: number): bigint {
    return this.levels[level].get(index) ?? this.zeros[level];
  }

  leaf(index: number): bigint {
    return this.node(0, index);
  }

  root(): bigint {
    return this.node(DEPTH, 0);
  }

  set(index: number, value: bigint): void {
    this.levels[0].set(index, value);
    let i = index;
    for (let level = 0; level < DEPTH; level++) {
      const parent = Math.floor(i / 2);
      this.levels[level + 1].set(parent, this.hash(NODE_TAG, this.node(level, parent * 2), this.node(level, parent * 2 + 1)));
      i = parent;
    }
  }

  path(index: number): bigint[] {
    const out: bigint[] = [];
    let i = index;
    for (let level = 0; level < DEPTH; level++) {
      out.push(this.node(level, i ^ 1));
      i = Math.floor(i / 2);
    }
    return out;
  }

  upperSiblings(chunkIndex: number): bigint[] {
    const out: bigint[] = [];
    for (let level = CHUNK_BITS; level < DEPTH; level++) {
      out.push(this.node(level, Math.floor(chunkIndex / 2 ** (level - CHUNK_BITS)) ^ 1));
    }
    return out;
  }
}

/// What a wallet does with chunk(): hash the 256 leaves up to the chunk root, then fold in the upper siblings.
export function rootFromChunk(hash: Hash3, chunkIndex: number, leaves: bigint[], upperSiblings: bigint[]): bigint {
  let layer = leaves;
  for (let level = 0; level < CHUNK_BITS; level++) {
    const next: bigint[] = [];
    for (let i = 0; i < layer.length; i += 2) next.push(hash(NODE_TAG, layer[i], layer[i + 1]));
    layer = next;
  }
  let node = layer[0];
  let index = chunkIndex;
  for (const sibling of upperSiblings) {
    node = index % 2 === 0 ? hash(NODE_TAG, node, sibling) : hash(NODE_TAG, sibling, node);
    index = Math.floor(index / 2);
  }
  return node;
}

export { vectors };
