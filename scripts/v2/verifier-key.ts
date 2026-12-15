import hre from "hardhat";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { keccak256 } from "ethers";

// IS_DEV and VKEY_HASH are labels that tools.ts writes next to the verification key. Only the key points decide which
// proofs the verifier accepts, so these checks tie the labels to the points, through the vkey.json the hash covers.

export const VERIFIER_FQN = "contracts/v2/verifiers/KanonNrVerifierV2.sol:KanonNrVerifierV2";
/** The dev setup circom/v2/build.sh runs on one machine. Whoever ran it can forge proofs, so never on a production chain. */
export const DEV_VKEY_HASH = "0x5ffefe758dfc7e4cb68a6a11cd8c6b8cedb3a40afb9548f89af638fa68522dfa";

const CIRCUIT_DIR = join(__dirname, "..", "..", "circom", "v2");

export interface VerifierBuild {
  isDev: boolean;
  vkeyHash: string;
  /** every constant of the build's source, by name: alphax, IC0x and so on */
  constants: Map<string, string>;
}

interface AstNode {
  nodeType?: string;
  name?: string;
  constant?: boolean;
  value?: { value?: string };
}

/** The KanonNrVerifierV2 build's source constants, so they are known before anything is deployed. */
export async function verifierBuild(): Promise<VerifierBuild> {
  const info = await hre.artifacts.getBuildInfo(VERIFIER_FQN);
  if (info === undefined) throw new Error(`no build info for ${VERIFIER_FQN}, run npx hardhat compile`);
  const constants = new Map<string, string>();
  const walk = (n: unknown): void => {
    if (n === null || typeof n !== "object") return;
    const node = n as AstNode;
    if (node.nodeType === "VariableDeclaration" && node.constant === true && node.name !== undefined && node.value?.value !== undefined) {
      constants.set(node.name, node.value.value);
    }
    Object.values(n).forEach(walk);
  };
  walk(info.output.sources[VERIFIER_FQN.split(":")[0]].ast);
  const isDev = constants.get("IS_DEV");
  const vkeyHash = constants.get("VKEY_HASH");
  if (isDev === undefined || vkeyHash === undefined) throw new Error(`${VERIFIER_FQN} has no IS_DEV or VKEY_HASH constant`);
  return { isDev: isDev === "true", vkeyHash: vkeyHash.toLowerCase(), constants };
}

export interface VerificationKey {
  protocol?: unknown;
  curve?: unknown;
  nPublic?: unknown;
  vk_alpha_1?: unknown;
  vk_beta_2?: unknown;
  vk_gamma_2?: unknown;
  vk_delta_2?: unknown;
  IC?: unknown;
}

export interface TrackedCircuit {
  isDev: boolean;
  vkeyHash: string;
  vkeyFile: string;
  /** keccak256 of the vkey.json bytes, the way tools.ts finalize computes VKEY_HASH */
  vkeyFileHash: string;
  vkey: VerificationKey;
}

/** circom/v2/manifest.json and the vkey.json it names. */
export function trackedCircuit(dir: string = CIRCUIT_DIR): TrackedCircuit {
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { dev: boolean; vkeyHash: string; files: { vkey: string } };
  const vkeyFile = join(dir, m.files.vkey);
  if (!existsSync(vkeyFile)) throw new Error(`circom/v2/manifest.json names ${m.files.vkey}, which is not in circom/v2`);
  const bytes = readFileSync(vkeyFile);
  return {
    isDev: m.dev,
    vkeyHash: m.vkeyHash.toLowerCase(),
    vkeyFile,
    vkeyFileHash: keccak256(bytes),
    vkey: JSON.parse(bytes.toString("utf8")) as VerificationKey,
  };
}

/** The constants snarkjs writes for a vkey, as its Groth16 verifier template names them. G2 points have x and y swapped. */
export function vkeyConstants(vkey: VerificationKey): Map<string, string> | string {
  const g1 = (p: unknown): p is string[] => Array.isArray(p) && p.length === 3 && p[2] === "1" && p.every((x) => typeof x === "string");
  const g2 = (p: unknown): p is string[][] =>
    Array.isArray(p) && p.length === 3 && p[2]?.[0] === "1" && p[2]?.[1] === "0" && p.every((x) => Array.isArray(x) && x.length === 2);
  if (vkey.protocol !== "groth16" || vkey.curve !== "bn128") return "is not a groth16 bn128 key";
  const { vk_alpha_1: alpha, vk_beta_2: beta, vk_gamma_2: gamma, vk_delta_2: delta, IC: ic } = vkey;
  if (!g1(alpha) || !g2(beta) || !g2(gamma) || !g2(delta)) return "has a malformed alpha, beta, gamma or delta point";
  if (!Array.isArray(ic) || ic.length !== Number(vkey.nPublic) + 1 || !ic.every(g1)) return "has a malformed IC list";
  const out = new Map<string, string>([
    ["alphax", alpha[0]],
    ["alphay", alpha[1]],
  ]);
  for (const [name, p] of [
    ["beta", beta],
    ["gamma", gamma],
    ["delta", delta],
  ] as const) {
    out.set(`${name}x1`, p[0][1]);
    out.set(`${name}x2`, p[0][0]);
    out.set(`${name}y1`, p[1][1]);
    out.set(`${name}y2`, p[1][0]);
  }
  ic.forEach((p, i) => {
    out.set(`IC${i}x`, p[0]);
    out.set(`IC${i}y`, p[1]);
  });
  return out;
}

/** Where the build, circom/v2/manifest.json and its vkey.json disagree. Empty when VKEY_HASH names the key the build verifies with. */
export function verifierKeyMismatches(build: VerifierBuild, tracked: TrackedCircuit): string[] {
  const problems: string[] = [];
  if (tracked.vkeyFileHash !== tracked.vkeyHash) {
    problems.push(`${tracked.vkeyFile} hashes to ${tracked.vkeyFileHash}, but circom/v2/manifest.json says vkeyHash ${tracked.vkeyHash}`);
  }
  if (build.vkeyHash !== tracked.vkeyHash || build.isDev !== tracked.isDev) {
    problems.push(
      `the KanonNrVerifierV2 build (IS_DEV ${build.isDev}, VKEY_HASH ${build.vkeyHash}) is not the circuit in circom/v2/manifest.json ` +
        `(dev ${tracked.isDev}, vkeyHash ${tracked.vkeyHash})`,
    );
  }
  const want = vkeyConstants(tracked.vkey);
  if (typeof want === "string") return [...problems, `${tracked.vkeyFile} ${want}`];
  const differ = [...want].filter(([name, value]) => build.constants.get(name) !== value).map(([name]) => name);
  const extra = [...build.constants.keys()].filter((name) => /^IC\d+[xy]$/.test(name) && !want.has(name));
  if (differ.length > 0 || extra.length > 0) {
    problems.push(`the KanonNrVerifierV2 build does not verify with ${tracked.vkeyFile}: ${[...differ, ...extra].join(", ")} differ`);
  }
  return problems;
}
