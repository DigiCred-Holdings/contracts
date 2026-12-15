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
export const ENTRY_TAG = BigInt(vectors.constants.tags.ENTRY_TAG);
export const LIVE = BigInt(vectors.constants.live);
export const NOW = BigInt(vectors.constants.now);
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

export interface Entry {
  leaf: bigint;
  issuedAt: bigint;
  revokedAt: bigint;
}

export function timesOf(entry: Entry): bigint {
  return entry.issuedAt | (entry.revokedAt << 64n);
}

/// Sparse depth 24 tree with the KNR-2 node rule Poseidon(NODE_TAG, left, right), built off chain. Level 0 holds the entry hashes.
export class PoseidonTree {
  readonly zeros: bigint[];
  readonly entries = new Map<number, Entry>();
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
    return this.entries.get(index)?.leaf ?? 0n;
  }

  times(index: number): bigint {
    const entry = this.entries.get(index);
    return entry ? timesOf(entry) : 0n;
  }

  isLive(index: number): boolean {
    return this.entries.get(index)?.revokedAt === LIVE;
  }

  insert(index: number, leaf: bigint, at: number): void {
    this.setEntry(index, { leaf, issuedAt: BigInt(at), revokedAt: LIVE });
  }

  revoke(index: number, at: number): void {
    const entry = this.entries.get(index);
    if (entry?.revokedAt === LIVE) this.setEntry(index, { ...entry, revokedAt: BigInt(at) });
  }

  private setEntry(index: number, entry: Entry): void {
    this.entries.set(index, entry);
    this.set(index, this.hash(ENTRY_TAG, entry.leaf, timesOf(entry)));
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

/// What a wallet does with chunk(): hash the 256 entries, then up to the chunk root, then fold in the upper siblings.
export function rootFromChunk(
  hash: Hash3,
  chunkIndex: number,
  leaves: bigint[],
  times: bigint[],
  upperSiblings: bigint[],
): bigint {
  let layer = leaves.map((leaf, i) => (leaf === 0n ? 0n : hash(ENTRY_TAG, leaf, times[i])));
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
