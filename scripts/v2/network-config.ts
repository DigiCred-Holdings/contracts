import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { SigningKey, ZeroAddress, getAddress, id, isAddress, isHexString } from "ethers";
import { MIN_MEMBERS } from "./lib";
import { GOVERNANCE_POLICY } from "./verify-vdr";

// The deploy config of one network, described field by field in deploy/v2/networks/README.md.

export const NETWORKS_DIR = join(__dirname, "..", "..", "deploy", "v2", "networks");

export interface GovernanceConfig {
  members: string[];
  votingDelay: number;
  votingPeriod: number;
  quorumPercent: number;
  timelockDelay: number;
}

export interface VdrConfig extends GovernanceConfig {
  name: string;
  governanceOrgId: string;
  governanceOrgName: string;
  endpoint: string;
  metadataURI: string;
  graceSeconds: number;
  governanceDidKeys: string[];
}

export interface NetworkConfig {
  network: string;
  chainId: number;
  genesisHash: string;
  production: boolean;
  deployKey: string;
  pauser: string;
  pauserOwners: string[];
  pauserThreshold: number;
  devVerifier: boolean;
  verifierVkeyHash: string;
  kanon: GovernanceConfig;
  vdrs: VdrConfig[];
  removeAfterDeploy: string[];
  keepDeployers: string[];
}

export interface LoadedConfig {
  config: NetworkConfig;
  /** keccak256 of the config with its keys sorted, so a reformatted file keeps its hash */
  hash: string;
  /** Wrong types, unknown keys and values the contracts would refuse. */
  problems: string[];
  placeholders: string[];
}

const VDR_NAME = /^[a-z][a-z0-9]{2,15}$/;
const RESERVED_VDR_NAMES = ["org", "user", "kanon", "did", "schema", "creddef", "revreg"];
const MAX_ORG_NAME_BYTES = 128;
const MAX_URL_BYTES = 512;
// KanonDidRegistry MAX_ENTRIES: registerDid reverts TooManyEntries above it
const MAX_DID_KEYS = 16;

export function isPlaceholder(v: unknown): v is string {
  return typeof v === "string" && v.startsWith("<") && v.endsWith(">");
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

function placeholdersIn(v: unknown, path: string, out: string[]): void {
  if (isPlaceholder(v)) out.push(`${path}: ${v}`);
  else if (Array.isArray(v)) v.forEach((x, i) => placeholdersIn(x, `${path}[${i}]`, out));
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) placeholdersIn(x, path === "" ? k : `${path}.${k}`, out);
  }
}

function onCurve(key: string): boolean {
  try {
    return /^0x0[23]/.test(key) && SigningKey.computePublicKey(key, true) === key;
  } catch {
    return false;
  }
}

function utf8Length(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** Reads typed values out of the parsed JSON. A placeholder is reported once by placeholdersIn, never here. */
class Reader {
  readonly problems: string[] = [];

  object(v: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
    if (v === null || typeof v !== "object" || Array.isArray(v)) {
      this.problems.push(`${path || "the config"} must be an object`);
      return {};
    }
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!keys.includes(k)) this.problems.push(`${path === "" ? k : `${path}.${k}`} is not a known field`);
    for (const k of keys) if (!(k in o)) this.problems.push(`${path === "" ? k : `${path}.${k}`} is missing`);
    return o;
  }

  string(v: unknown, path: string): string {
    if (isPlaceholder(v)) return "";
    if (typeof v === "string") return v;
    this.problems.push(`${path} must be a string`);
    return "";
  }

  integer(v: unknown, path: string, min: number, max: number): number {
    if (isPlaceholder(v)) return min;
    if (typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max) return v;
    this.problems.push(`${path} must be a whole number from ${min} to ${max}, got ${JSON.stringify(v)}`);
    return min;
  }

  boolean(v: unknown, path: string): boolean {
    if (typeof v === "boolean") return v;
    if (!isPlaceholder(v)) this.problems.push(`${path} must be true or false`);
    return false;
  }

  // Only the EIP-55 form: an all lowercase address carries no checksum, so a typo in it would pass
  address(v: unknown, path: string): string {
    if (isPlaceholder(v)) return ZeroAddress;
    if (typeof v === "string" && isAddress(v) && v === getAddress(v) && v !== ZeroAddress) return v;
    if (typeof v === "string" && isAddress(v) && getAddress(v) !== ZeroAddress) {
      this.problems.push(`${path} must be in its checksummed form ${getAddress(v)} (cast to-check-sum-address prints it), got ${JSON.stringify(v)}`);
    } else {
      this.problems.push(`${path} must be a non-zero address with a valid checksum, got ${JSON.stringify(v)}`);
    }
    return ZeroAddress;
  }

  addresses(v: unknown, path: string): string[] {
    return this.array(v, path).map((a, i) => this.address(a, `${path}[${i}]`));
  }

  array(v: unknown, path: string): unknown[] {
    if (Array.isArray(v)) return v;
    if (!isPlaceholder(v)) this.problems.push(`${path} must be a list`);
    return [];
  }

  bytes(v: unknown, path: string, length: number, what: string): string {
    if (isPlaceholder(v)) return "0x" + "00".repeat(length);
    if (typeof v === "string" && isHexString(v, length)) return v.toLowerCase();
    this.problems.push(`${path} must be ${what}, got ${JSON.stringify(v)}`);
    return "0x" + "00".repeat(length);
  }
}

const GOVERNANCE_KEYS = ["members", "votingDelay", "votingPeriod", "quorumPercent", "timelockDelay"] as const;
const VDR_KEYS = [
  "name",
  "governanceOrgId",
  "governanceOrgName",
  "endpoint",
  "metadataURI",
  "graceSeconds",
  "governanceDidKeys",
  ...GOVERNANCE_KEYS,
] as const;
const TOP_KEYS = [
  "network",
  "chainId",
  "genesisHash",
  "production",
  "deployKey",
  "pauser",
  "pauserOwners",
  "pauserThreshold",
  "devVerifier",
  "verifierVkeyHash",
  "kanon",
  "vdrs",
  "removeAfterDeploy",
  "keepDeployers",
] as const;

// Range errors here are type errors (a voting period of -1). The documented policy bounds are votingProblems.
function readGovernance(r: Reader, o: Record<string, unknown>, path: string): GovernanceConfig {
  const max = Number.MAX_SAFE_INTEGER;
  return {
    members: r.addresses(o.members, `${path}.members`),
    votingDelay: r.integer(o.votingDelay, `${path}.votingDelay`, 0, max),
    votingPeriod: r.integer(o.votingPeriod, `${path}.votingPeriod`, 0, max),
    quorumPercent: r.integer(o.quorumPercent, `${path}.quorumPercent`, 0, 100),
    timelockDelay: r.integer(o.timelockDelay, `${path}.timelockDelay`, 0, max),
  };
}

function readVdr(r: Reader, v: unknown, path: string): VdrConfig {
  const o = r.object(v, path, VDR_KEYS);
  const name = r.string(o.name, `${path}.name`);
  if (!isPlaceholder(o.name) && (!VDR_NAME.test(name) || RESERVED_VDR_NAMES.includes(name))) {
    r.problems.push(`${path}.name must match ${VDR_NAME.source} and not be one of ${RESERVED_VDR_NAMES.join(", ")}, got ${JSON.stringify(name)}`);
  }
  const governanceOrgId = r.bytes(o.governanceOrgId, `${path}.governanceOrgId`, 16, "a lowercase uuid v4 as 0x and 32 hex digits");
  if (!isPlaceholder(o.governanceOrgId) && (governanceOrgId !== o.governanceOrgId || governanceOrgId[14] !== "4" || !"89ab".includes(governanceOrgId[18]))) {
    r.problems.push(`${path}.governanceOrgId must be a lowercase uuid v4 (version nibble 4, variant 8 to b), got ${JSON.stringify(o.governanceOrgId)}`);
  }
  const governanceOrgName = r.string(o.governanceOrgName, `${path}.governanceOrgName`);
  if (!isPlaceholder(o.governanceOrgName) && (governanceOrgName === "" || utf8Length(governanceOrgName) > MAX_ORG_NAME_BYTES)) {
    r.problems.push(`${path}.governanceOrgName must be 1 to ${MAX_ORG_NAME_BYTES} bytes`);
  }
  const endpoint = r.string(o.endpoint, `${path}.endpoint`);
  if (!isPlaceholder(o.endpoint) && (!endpoint.startsWith("https://") || utf8Length(endpoint) > MAX_URL_BYTES)) {
    r.problems.push(`${path}.endpoint must be an https URL of at most ${MAX_URL_BYTES} bytes, got ${JSON.stringify(endpoint)}`);
  }
  const metadataURI = r.string(o.metadataURI, `${path}.metadataURI`);
  if (utf8Length(metadataURI) > MAX_URL_BYTES) r.problems.push(`${path}.metadataURI must be at most ${MAX_URL_BYTES} bytes`);
  const keys = r.array(o.governanceDidKeys, `${path}.governanceDidKeys`);
  if (keys.length === 0 && !isPlaceholder(o.governanceDidKeys)) r.problems.push(`${path}.governanceDidKeys must list at least one key`);
  if (keys.length > MAX_DID_KEYS) r.problems.push(`${path}.governanceDidKeys lists ${keys.length} keys, KanonDidRegistry takes at most ${MAX_DID_KEYS}`);
  const governanceDidKeys = keys.map((k, i) => {
    const key = r.bytes(k, `${path}.governanceDidKeys[${i}]`, 33, "a compressed secp256k1 public key (0x02 or 0x03 and 32 bytes)");
    if (!isPlaceholder(k) && !onCurve(key)) r.problems.push(`${path}.governanceDidKeys[${i}] is not a compressed secp256k1 public key`);
    return key;
  });
  return {
    ...readGovernance(r, o, path),
    name,
    governanceOrgId,
    governanceOrgName,
    endpoint,
    metadataURI,
    graceSeconds: r.integer(o.graceSeconds, `${path}.graceSeconds`, 0, Number(GOVERNANCE_POLICY.maxGraceSeconds)),
    governanceDidKeys,
  };
}

function duplicates(xs: string[]): string[] {
  return [...new Set(xs.filter((x, i) => x !== ZeroAddress && xs.indexOf(x) !== i))];
}

export function loadNetworkConfig(file: string): LoadedConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`can't read the network config ${file}: ${(err as Error).message}`);
  }
  const r = new Reader();
  const o = r.object(raw, "", TOP_KEYS);
  const vdrs = r.array(o.vdrs, "vdrs").map((v, i) => readVdr(r, v, `vdrs[${i}]`));
  if (vdrs.length === 0 && !isPlaceholder(o.vdrs)) r.problems.push("vdrs must list at least one VDR");
  const names = vdrs.map((v) => v.name).filter((n) => n !== "");
  if (new Set(names).size !== names.length) r.problems.push(`vdrs has a name twice: ${names.join(", ")}`);
  const orgIds = vdrs.map((v) => v.governanceOrgId);
  if (new Set(orgIds).size !== orgIds.length) r.problems.push("vdrs has a governanceOrgId twice");

  const pauserOwners = r.addresses(o.pauserOwners, "pauserOwners");
  if (pauserOwners.length === 0 && !isPlaceholder(o.pauserOwners)) r.problems.push("pauserOwners must list the pauser Safe's signers");
  if (duplicates(pauserOwners).length > 0) r.problems.push(`pauserOwners lists ${duplicates(pauserOwners).join(", ")} twice`);
  const config: NetworkConfig = {
    network: r.string(o.network, "network"),
    chainId: r.integer(o.chainId, "chainId", 1, Number.MAX_SAFE_INTEGER),
    genesisHash: r.bytes(o.genesisHash, "genesisHash", 32, "the 32-byte hash of block 0"),
    production: r.boolean(o.production, "production"),
    deployKey: r.address(o.deployKey, "deployKey"),
    pauser: r.address(o.pauser, "pauser"),
    pauserOwners,
    pauserThreshold: r.integer(o.pauserThreshold, "pauserThreshold", 1, Math.max(1, pauserOwners.length)),
    devVerifier: r.boolean(o.devVerifier, "devVerifier"),
    verifierVkeyHash: r.bytes(o.verifierVkeyHash, "verifierVkeyHash", 32, "the 32-byte VKEY_HASH of the KNR-2 verifier"),
    kanon: readGovernance(r, r.object(o.kanon, "kanon", GOVERNANCE_KEYS), "kanon"),
    vdrs,
    removeAfterDeploy: r.addresses(o.removeAfterDeploy, "removeAfterDeploy"),
    keepDeployers: r.addresses(o.keepDeployers, "keepDeployers"),
  };
  if (config.network === "" && !isPlaceholder(o.network)) r.problems.push("network must name the hardhat network");
  if (config.production && config.devVerifier) r.problems.push("devVerifier must be false on a production network");
  if (config.production && !isPlaceholder(o.pauserThreshold) && config.pauserThreshold < 2) r.problems.push("pauserThreshold must be 2 or more on a production network");
  const kept = new Set(config.keepDeployers);
  for (const a of [config.deployKey, ...config.removeAfterDeploy]) {
    if (a !== ZeroAddress && kept.has(a)) r.problems.push(`keepDeployers lists ${a}, which ${a === config.deployKey ? "is the deploy key" : "removeAfterDeploy also lists"}`);
  }

  const placeholders: string[] = [];
  placeholdersIn(raw, "", placeholders);
  return { config, hash: id(canonical(raw)), problems: r.problems, placeholders };
}

function governances(c: NetworkConfig): [string, GovernanceConfig][] {
  return [["kanon", c.kanon], ...c.vdrs.map((v, i): [string, GovernanceConfig] => [`vdrs[${i}] (${v.name})`, v])];
}

export function memberProblems(c: NetworkConfig): string[] {
  const problems: string[] = [];
  for (const [label, g] of governances(c)) {
    const known = g.members.filter((m) => m !== ZeroAddress);
    const distinct = new Set(known);
    if (distinct.size < MIN_MEMBERS) problems.push(`${label}: needs at least ${MIN_MEMBERS} distinct members, got ${distinct.size}`);
    if (distinct.size !== known.length) problems.push(`${label}: lists a member twice`);
    if (c.deployKey !== ZeroAddress && distinct.has(c.deployKey)) problems.push(`${label}: the deploy key ${c.deployKey} must not be a member`);
  }
  return problems;
}

/** GOVERNANCE_POLICY in verify-vdr.ts, the bounds docs/v2/ASSUMPTIONS.md writes down and verify-vdr.ts checks. */
export function votingProblems(c: NetworkConfig): string[] {
  const p = GOVERNANCE_POLICY;
  const problems: string[] = [];
  const within = (label: string, field: string, v: number, min: bigint, max: bigint, unit: string): void => {
    if (BigInt(v) < min || BigInt(v) > max) problems.push(`${label}: ${field} is ${v} ${unit}, policy allows ${min} to ${max}`);
  };
  for (const [label, g] of governances(c)) {
    within(label, "votingDelay", g.votingDelay, 0n, p.maxVotingDelay, "blocks");
    within(label, "votingPeriod", g.votingPeriod, p.minVotingPeriod, p.maxVotingPeriod, "blocks");
    within(label, "quorumPercent", g.quorumPercent, p.minQuorumPercent, p.maxQuorumPercent, "percent");
    within(label, "timelockDelay", g.timelockDelay, p.minTimelockDelay, p.maxTimelockDelay, "s");
  }
  return problems;
}

/** The genesis hash each config in deploy/v2/networks pins, by file name. Placeholders are left out. */
export function pinnedGenesisHashes(dir: string = NETWORKS_DIR): Map<string, string> {
  const pinned = new Map<string, string>();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const hash = (JSON.parse(readFileSync(join(dir, f), "utf8")) as { genesisHash?: unknown }).genesisHash;
    if (typeof hash === "string" && isHexString(hash, 32)) pinned.set(f, hash.toLowerCase());
  }
  return pinned;
}

/** deploy-local.ts deploys the dev verifier, test members and a 1-block vote, so it must never reach a real network. */
export function realNetworkProblem(networkName: string, genesisHash: string, dir: string = NETWORKS_DIR): string | null {
  if (networkName.startsWith("kanon-")) return `${networkName} is a real network, deploy there with scripts/v2/deploy-network.ts (docs/v2/DEPLOY.md)`;
  for (const [file, hash] of pinnedGenesisHashes(dir)) {
    if (hash === genesisHash.toLowerCase()) return `block 0 of this chain is ${genesisHash}, which ${file} pins for a real network. Deploy there with scripts/v2/deploy-network.ts`;
  }
  return null;
}
