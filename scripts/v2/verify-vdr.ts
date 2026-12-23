import hre, { ethers } from "hardhat";
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { AbiCoder, getAddress, id, keccak256, Log, toBeHex, TransactionReceipt, ZeroAddress, ZeroHash } from "ethers";
import { DEFAULT_GRACE_SECONDS } from "./deploy";
import { KanonRevocationRegistry } from "../../typechain-types";
import { DEV_CHAIN_IDS, chainKind, requireVerifierAllowed, requiresDeployAllowlist } from "./lib";
import { DEV_VKEY_HASH, VERIFIER_FQN, trackedCircuit, verifierBuild, verifierKeyMismatches } from "./verifier-key";

// Pre-vote check for a registerVdr proposal. registerVdr itself can't tell who controls a stack, because a hostile
// contract can answer hasRole however it likes, so Kanon members run this against the proposed info address first.

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const LOG_PAGE = 5000;
const UPGRADED = id("Upgraded(address)");

// the proxy hardhat-upgrades deploys, so deployProxy output matches it byte for byte
const STOCK_PROXY_ARTIFACT =
  "@openzeppelin/upgrades-core/artifacts/@openzeppelin/contracts-v5/proxy/ERC1967/ERC1967Proxy.sol/ERC1967Proxy.json";

const ROLE_NAMES = ["DEFAULT_ADMIN", "UPGRADER", "CONFIG", "GOVERNANCE", "PAUSER"] as const;
type RoleName = (typeof ROLE_NAMES)[number];
const ROLE_IDS: Record<RoleName, string> = {
  DEFAULT_ADMIN: ZeroHash,
  UPGRADER: id("kanon.v2.UPGRADER_ROLE"),
  CONFIG: id("kanon.v2.CONFIG_ROLE"),
  GOVERNANCE: id("kanon.v2.GOVERNANCE_ROLE"),
  PAUSER: id("kanon.v2.PAUSER_ROLE"),
};

const CONTRACTS = {
  info: "contracts/v2/resolver/KanonVdrInfo.sol:KanonVdrInfo",
  orgRegistry: "contracts/v2/registries/KanonOrgRegistry.sol:KanonOrgRegistry",
  didRegistry: "contracts/v2/registries/KanonDidRegistry.sol:KanonDidRegistry",
  schemaRegistry: "contracts/v2/registries/KanonSchemaRegistry.sol:KanonSchemaRegistry",
  credDefRegistry: "contracts/v2/registries/KanonCredDefRegistry.sol:KanonCredDefRegistry",
  revocationRegistry: "contracts/v2/registries/KanonRevocationRegistry.sol:KanonRevocationRegistry",
} as const;

const GOVERNOR_FQN = "contracts/v2/governance/KanonGovernor.sol:KanonGovernor";
const MEMBERSHIP_FQN = "contracts/v2/governance/KanonMembership.sol:KanonMembership";
const TIMELOCK_FQN = "contracts/v2/governance/KanonTimelockV2.sol:KanonTimelockV2";
const HASHER_FQN = "poseidon-solidity/PoseidonT4.sol:PoseidonT4";
const MIN_MEMBERS = 3n;
const TIMELOCK_ROLES = {
  DEFAULT_ADMIN: ZeroHash,
  PROPOSER: id("PROPOSER_ROLE"),
  EXECUTOR: id("EXECUTOR_ROLE"),
  CANCELLER: id("CANCELLER_ROLE"),
} as const;

/** Root of the empty depth 24 KNR-2 tree (REVOCATION.md section 2.3). Any other value means a different hasher. */
export const ZERO_ROOT = 4246502362692190979724870399051092888131299617337206362676313193849720805667n;

/** Governance settings Kanon members accept for a VDR or for Kanon itself. Delays are blocks, the timelock is seconds. */
export interface GovernancePolicy {
  minQuorumPercent: bigint;
  maxQuorumPercent: bigint;
  maxVotingDelay: bigint;
  minVotingPeriod: bigint;
  maxVotingPeriod: bigint;
  minTimelockDelay: bigint;
  maxTimelockDelay: bigint;
  /** NFR-005 bounds a revocation at about 95 s on the 60 s default, so a longer grace needs its own Kanon CONFIG vote. */
  maxGraceSeconds: bigint;
}

export const GOVERNANCE_POLICY: GovernancePolicy = {
  minQuorumPercent: 20n,
  maxQuorumPercent: 100n,
  maxVotingDelay: 120_960n,
  minVotingPeriod: 1n,
  maxVotingPeriod: 120_960n,
  minTimelockDelay: 1n,
  maxTimelockDelay: 7n * 86_400n,
  maxGraceSeconds: BigInt(DEFAULT_GRACE_SECONDS),
};

export interface VetParams {
  info: string;
  kanonTimelock: string;
  pauser: string;
  resolver: string;
  policy?: GovernancePolicy;
  /** see pagedLogs */
  fromBlock?: number;
}

export interface Governance {
  governor: string;
  timelock: string;
  membership: string;
}

interface DeployedBytecode {
  object: string;
  immutableReferences?: Record<string, { start: number; length: number }[]>;
}

interface BuildInfoFile {
  output?: { contracts?: Record<string, Record<string, { evm: { deployedBytecode: DeployedBytecode } }>> };
}

/** From the build-info json files in `dir` (an upgrade-refs release), the first that compiled `source:name`. */
function deployedBytecodeIn(dir: string, source: string, name: string): DeployedBytecode {
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const info = JSON.parse(readFileSync(join(dir, file), "utf8")) as BuildInfoFile;
    const found = info.output?.contracts?.[source]?.[name];
    if (found !== undefined) return found.evm.deployedBytecode;
  }
  throw new Error(`no build info for ${source}:${name} in ${dir}`);
}

/** The runtime of `fqn` in this checkout's build, or in the build-info files of `buildInfoDir` when given. */
export async function expectedRuntime(
  fqn: string,
  buildInfoDir?: string,
): Promise<{ code: string; immutables: { start: number; length: number }[] }> {
  const [source, name] = fqn.split(":");
  let out: DeployedBytecode;
  if (buildInfoDir === undefined) {
    const buildInfo = await hre.artifacts.getBuildInfo(fqn);
    if (buildInfo === undefined) throw new Error(`no build info for ${fqn}, run npx hardhat compile`);
    out = buildInfo.output.contracts[source][name].evm.deployedBytecode;
  } else {
    out = deployedBytecodeIn(buildInfoDir, source, name);
  }
  const immutables = Object.values(out.immutableReferences ?? {}).flat();
  return { code: "0x" + out.object, immutables };
}

export function mask(code: string, refs: { start: number; length: number }[]): string {
  const bytes = ethers.getBytes(code);
  for (const r of refs) bytes.fill(0, r.start, r.start + r.length);
  return ethers.hexlify(bytes);
}

export async function runsBuild(address: string, fqn: string, buildInfoDir?: string): Promise<boolean> {
  const expected = await expectedRuntime(fqn, buildInfoDir);
  const onChain = await ethers.provider.getCode(address);
  return onChain !== "0x" && mask(onChain, expected.immutables) === mask(expected.code, expected.immutables);
}

// A deployed library starts with PUSH20 <its own address> as a call guard, which the build leaves as zeros.
export async function runsLibraryBuild(address: string, fqn: string): Promise<boolean> {
  const expected = await expectedRuntime(fqn);
  const onChain = await ethers.provider.getCode(address);
  const guard = [{ start: 1, length: 20 }];
  return onChain !== "0x" && mask(onChain, guard) === mask(expected.code, guard);
}

export function stockProxyRuntime(): string {
  const artifact = JSON.parse(readFileSync(require.resolve(STOCK_PROXY_ARTIFACT), "utf8")) as { deployedBytecode: string };
  return artifact.deployedBytecode.toLowerCase();
}

/**
 * `fromBlock` may skip the blocks before the vetted contracts were created. A later block hides their constructor
 * events, and every vetted contract must show its constructor in the window (vetProxy, createdInWindow), so a wrong
 * value fails the check instead of passing it.
 */
export async function pagedLogs(address: string, topics: (string | string[] | null)[], fromBlock = 0): Promise<Log[]> {
  const out: Log[] = [];
  const latest = await ethers.provider.getBlockNumber();
  for (let from = fromBlock; from <= latest; from += LOG_PAGE) {
    out.push(...(await ethers.provider.getLogs({ address, fromBlock: from, toBlock: Math.min(from + LOG_PAGE - 1, latest), topics })));
  }
  return out;
}

/** KANON_VET_FROM_BLOCK, the first block of the deploy being checked (`firstBlock` in its deployment file). */
export function vetFromBlock(): number {
  const raw = process.env.KANON_VET_FROM_BLOCK || "0";
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`KANON_VET_FROM_BLOCK must be a block number, got ${JSON.stringify(raw)}`);
  return Number(raw);
}

export async function roleHolders(target: string, fromBlock = 0): Promise<Map<string, Set<string>>> {
  const iface = new ethers.Interface([
    "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
    "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
  ]);
  const holders = new Map<string, Set<string>>();
  const logs = await pagedLogs(target, [[iface.getEvent("RoleGranted")!.topicHash, iface.getEvent("RoleRevoked")!.topicHash]], fromBlock);
  for (const log of logs) {
    const parsed = iface.parseLog(log)!;
    const role = parsed.args.role as string;
    const set = holders.get(role) ?? new Set<string>();
    if (parsed.name === "RoleGranted") set.add(getAddress(parsed.args.account as string));
    else set.delete(getAddress(parsed.args.account as string));
    holders.set(role, set);
  }
  return holders;
}

const ROLE_EVENTS = new ethers.Interface([
  "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
  "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
]);

function fromConstructor(receipt: TransactionReceipt | null, address: string): boolean {
  return receipt?.contractAddress != null && getAddress(receipt.contractAddress) === getAddress(address);
}

async function firstLog(address: string, fromBlock: number): Promise<Log | null> {
  const latest = await ethers.provider.getBlockNumber();
  for (let from = fromBlock; from <= latest; from += LOG_PAGE) {
    const logs = await ethers.provider.getLogs({ address, fromBlock: from, toBlock: Math.min(from + LOG_PAGE - 1, latest) });
    if (logs.length > 0) return logs[0];
  }
  return null;
}

/**
 * A timelock, Governor or membership is no proxy, so vetProxy's constructor rule does not cover it. Each emits events
 * in its constructor, so its first event at or after `fromBlock` must come from that constructor. Otherwise it was
 * created earlier, and its earlier events (an admin grant, a mint, a scheduled call) are outside what the check reads.
 */
export async function createdInWindow(label: string, address: string, fromBlock: number): Promise<string[]> {
  if (fromBlock === 0) return [];
  const first = await firstLog(address, fromBlock);
  const where = `so it was created before block ${fromBlock} and its earlier events are not checked. Check from block 0`;
  if (first === null) return [`${label} ${address}: no event since block ${fromBlock}, ${where}`];
  if (fromConstructor(await ethers.provider.getTransactionReceipt(first.transactionHash), address)) return [];
  return [`${label} ${address}: its first event since block ${fromBlock} is not from its constructor (tx ${first.transactionHash}), ${where}`];
}

/** Only the timelock itself holds DEFAULT_ADMIN, so a role change after its constructor sent by anyone else means another admin. */
async function foreignTimelockRoleChanges(label: string, timelock: string, fromBlock: number): Promise<string[]> {
  const problems: string[] = [];
  const topics = [ROLE_EVENTS.getEvent("RoleGranted")!.topicHash, ROLE_EVENTS.getEvent("RoleRevoked")!.topicHash];
  for (const log of await pagedLogs(timelock, [topics], fromBlock)) {
    const parsed = ROLE_EVENTS.parseLog(log)!;
    const sender = getAddress(parsed.args.sender as string);
    if (sender === getAddress(timelock)) continue;
    if (fromConstructor(await ethers.provider.getTransactionReceipt(log.transactionHash), timelock)) continue;
    const what = parsed.name === "RoleGranted" ? "granted" : "revoked";
    problems.push(`${label} ${timelock}: ${sender} ${what} role ${parsed.args.role as string} for ${parsed.args.account as string} in tx ${log.transactionHash}, not the timelock itself`);
  }
  return problems;
}

/** True when the receipt carries a CallExecuted of `timelock` whose target is `target`. */
export function executedBy(receipt: TransactionReceipt | null, timelock: string, target: string): boolean {
  return (receipt?.logs ?? []).some(
    (log) =>
      getAddress(log.address) === getAddress(timelock) &&
      log.topics[0] === CALL_EXECUTED &&
      getAddress(KANON_CALLS.parseLog(log)!.args.target as string) === getAddress(target),
  );
}

/** Where a Kanon proposal's calls start: the Kanon timelock, or a Governor on the audited build that proposes to it. */
export interface KanonEntry {
  timelock: string;
  governors: Set<string>;
  /** where log reads start, see pagedLogs */
  fromBlock: number;
}

export async function kanonEntry(kanonTimelock: string, fromBlock = 0): Promise<KanonEntry> {
  const timelock = getAddress(kanonTimelock);
  const governors = new Set<string>();
  for (const holder of (await roleHolders(timelock, fromBlock)).get(TIMELOCK_ROLES.PROPOSER) ?? new Set<string>()) {
    if (!(await runsBuild(holder, GOVERNOR_FQN))) continue;
    const bound = await (await ethers.getContractAt("KanonGovernor", holder)).timelock().catch(() => ZeroAddress);
    if (getAddress(bound) === timelock) governors.add(holder);
  }
  return { timelock, governors, fromBlock };
}

const ENTRY_CALLS = new ethers.Interface([
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt)",
]);
const TIMELOCK_EXECUTE = [ENTRY_CALLS.getFunction("execute")!.selector, ENTRY_CALLS.getFunction("executeBatch")!.selector];
const GOVERNOR_EXECUTE = id("execute(address[],uint256[],bytes[],bytes32)").slice(0, 10);

/**
 * A Kanon log in the receipt doesn't prove the rest of the tx was Kanon's: the timelock's execute and the Governor's
 * queue and execute are public, so a contract can bundle them with its own writes. Only a tx whose top-level call is
 * execute on the Kanon timelock or a Kanon Governor ran nothing but a Kanon proposal.
 */
export async function fromKanonProposal(hash: string, entry: KanonEntry): Promise<boolean> {
  const tx = await ethers.provider.getTransaction(hash);
  if (tx?.to == null) return false;
  const to = getAddress(tx.to);
  const selector = tx.data.slice(0, 10).toLowerCase();
  if (to === entry.timelock) return TIMELOCK_EXECUTE.includes(selector);
  return entry.governors.has(to) && selector === GOVERNOR_EXECUTE;
}

export interface ExpectedRole {
  name: string;
  holder: string;
}

/**
 * Who could ever act on the contract, not only who holds each role now. A holder can use a role and then hand it on,
 * and what it wrote stays. So every role change after the proxy constructor must be a Kanon proposal on this contract,
 * and every constructor grant must name the expected holder, unless a Kanon proposal took it back later.
 */
export async function vetRoleHistory(
  label: string,
  address: string,
  expected: Map<string, ExpectedRole>,
  entry: KanonEntry,
): Promise<string[]> {
  const problems: string[] = [];
  const events: { granted: boolean; role: string; account: string; ctor: boolean; kanon: boolean }[] = [];
  const topics = [ROLE_EVENTS.getEvent("RoleGranted")!.topicHash, ROLE_EVENTS.getEvent("RoleRevoked")!.topicHash];
  for (const log of await pagedLogs(address, [topics], entry.fromBlock)) {
    const parsed = ROLE_EVENTS.parseLog(log)!;
    const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
    const event = {
      granted: parsed.name === "RoleGranted",
      role: parsed.args.role as string,
      account: getAddress(parsed.args.account as string),
      ctor: fromConstructor(receipt, address),
      kanon: getAddress(parsed.args.sender as string) === entry.timelock && (await fromKanonProposal(log.transactionHash, entry)),
    };
    events.push(event);
    const role = expected.get(event.role)?.name ?? event.role;
    if (!event.ctor && !event.kanon) {
      const what = event.granted ? `granted ${role} to` : `revoked ${role} from`;
      problems.push(`${label} ${address}: ${what} ${event.account} outside the proxy constructor and Kanon proposals in tx ${log.transactionHash}`);
    }
  }
  for (const [i, e] of events.entries()) {
    if (!e.granted || !e.ctor) continue;
    const want = expected.get(e.role);
    if (want !== undefined && e.account === getAddress(want.holder)) continue;
    const takenBack = events.slice(i + 1).some((r) => !r.granted && r.kanon && r.role === e.role && r.account === e.account);
    if (!takenBack) {
      problems.push(`${label} ${address}: the proxy constructor granted ${want?.name ?? e.role} to ${e.account}, expected ${want?.holder ?? "no holder"}`);
    }
  }
  return problems;
}

export async function implementationOf(proxy: string): Promise<string | null> {
  const slot = await ethers.provider.getStorage(proxy, IMPLEMENTATION_SLOT);
  return BigInt(slot) === 0n ? null : getAddress("0x" + slot.slice(26));
}

export interface ProxyReport {
  problems: string[];
  /** Each later implementation a Kanon proposal set, for members to match with that proposal. */
  upgrades: string[];
}

export function executedUpgrade(receipt: TransactionReceipt, kanonTimelock: string, proxy: string, implementation: string): boolean {
  return receipt.logs.some((log) => {
    if (getAddress(log.address) !== getAddress(kanonTimelock) || log.topics[0] !== CALL_EXECUTED) return false;
    const { target, data } = KANON_CALLS.parseLog(log)!.args;
    if (getAddress(target as string) !== getAddress(proxy)) return false;
    const call = KANON_CALLS.parseTransaction({ data: data as string });
    return call?.name === "upgradeToAndCall" && getAddress(call.args.newImplementation as string) === getAddress(implementation);
  });
}

/**
 * The proxy must be the stock OZ ERC1967Proxy and run the audited implementation. A custom proxy can forward to the
 * audited build and still keep its own storage write path, and a first implementation can write any storage before it
 * hands over, so the first Upgraded must come from the proxy constructor. Every later one must be an upgradeToAndCall
 * of that proxy executed by the Kanon timelock, and the last one must name the current implementation.
 */
export async function vetProxy(label: string, address: string, fqn: string, entry: KanonEntry): Promise<ProxyReport> {
  const code = await ethers.provider.getCode(address);
  if (code === "0x") return { problems: [`${label} ${address}: no code, not an ERC-1967 proxy`], upgrades: [] };
  const problems: string[] = [];
  if (code.toLowerCase() !== stockProxyRuntime()) problems.push(`${label} ${address}: proxy runtime is not the stock OZ ERC1967Proxy`);
  const impl = await implementationOf(address);
  if (impl === null) return { problems: [...problems, `${label} ${address}: not an ERC-1967 proxy`], upgrades: [] };
  if (!(await runsBuild(impl, fqn))) problems.push(`${label} ${address}: implementation ${impl} is not the audited ${fqn} build`);

  const proxy = getAddress(address);
  const upgrades: string[] = [];
  const logs = await pagedLogs(address, [UPGRADED], entry.fromBlock);
  const named = logs.map((l) => getAddress(ethers.dataSlice(l.topics[1], 12)));
  for (const [i, log] of logs.entries()) {
    const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
    const tx = log.transactionHash;
    if (i === 0) {
      if (receipt?.contractAddress == null || getAddress(receipt.contractAddress) !== proxy) {
        problems.push(`${label} ${address}: first Upgraded to ${named[0]} is not from the proxy constructor, tx ${tx}`);
      }
    } else if (receipt !== null && executedUpgrade(receipt, entry.timelock, proxy, named[i]) && (await fromKanonProposal(tx, entry))) {
      upgrades.push(`${label} ${address}: upgraded to ${named[i]} by a Kanon proposal in tx ${tx}`);
    } else {
      problems.push(`${label} ${address}: upgraded to ${named[i]} outside a Kanon proposal in tx ${tx}`);
    }
  }
  if (named.length === 0 || named[named.length - 1] !== impl) {
    problems.push(`${label} ${address}: implementation history [${named.join(", ")}] does not end at the current implementation ${impl}`);
  }
  return { problems, upgrades };
}

const CALL_EXECUTED = id("CallExecuted(bytes32,uint256,address,uint256,bytes)");
const KANON_CALLS = new ethers.Interface([
  "event CallExecuted(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data)",
  "function upgradeToAndCall(address newImplementation, bytes data)",
]);

const TIMELOCK_EVENTS = new ethers.Interface([
  "event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)",
]);
const PROPOSAL_QUEUED = id("ProposalQueued(uint256,uint256)");

/**
 * The timelock operation id the Governor schedules for each proposal it ever created, as GovernorTimelockControl
 * computes it: hashOperationBatch with no predecessor and salt bytes20(governor) ^ descriptionHash.
 */
async function proposalOperations(governor: string, fromBlock: number): Promise<Map<bigint, string>> {
  const iface = (await ethers.getContractAt("KanonGovernor", governor)).interface;
  const ids = new Map<bigint, string>();
  const salt = (descriptionHash: string): string => toBeHex((BigInt(getAddress(governor)) << 96n) ^ BigInt(descriptionHash), 32);
  for (const log of await pagedLogs(governor, [iface.getEvent("ProposalCreated").topicHash], fromBlock)) {
    const { proposalId, targets, values, calldatas, description } = iface.parseLog(log)!.args.toObject();
    const encoded = AbiCoder.defaultAbiCoder().encode(
      ["address[]", "uint256[]", "bytes[]", "bytes32", "bytes32"],
      [targets, values, calldatas, ZeroHash, salt(id(description as string))],
    );
    ids.set(proposalId as bigint, keccak256(encoded));
  }
  return ids;
}

/**
 * Every operation the timelock ever scheduled must be the operation of a proposal the Governor queued in that tx.
 * One scheduled any other way (by a bootstrap PROPOSER that was revoked later, even in the same tx as a public
 * Governor queue) survives the role cleanup and anyone can execute it when it is ready.
 */
export async function strayOperations(timelock: string, governor: string, label: string, fromBlock = 0): Promise<string[]> {
  const problems: string[] = [];
  const contract = await ethers.getContractAt("KanonTimelockV2", timelock);
  const operations = await proposalOperations(governor, fromBlock);
  const seen = new Set<string>();
  for (const log of await pagedLogs(timelock, [TIMELOCK_EVENTS.getEvent("CallScheduled")!.topicHash], fromBlock)) {
    const parsed = TIMELOCK_EVENTS.parseLog(log)!;
    const opId = parsed.args.id as string;
    if (seen.has(opId)) continue;
    seen.add(opId);
    const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
    const queued = (receipt?.logs ?? [])
      .filter((l) => getAddress(l.address) === getAddress(governor) && l.topics[0] === PROPOSAL_QUEUED)
      .map((l) => operations.get(BigInt(ethers.dataSlice(l.data, 0, 32))));
    if (queued.includes(opId)) continue;
    const state = (await contract.isOperationDone(opId)) ? "executed" : (await contract.isOperationPending(opId)) ? "pending" : "cancelled";
    const data = parsed.args.data as string;
    problems.push(
      `${label} ${timelock}: operation ${opId} (${state}, target ${parsed.args.target as string}, selector ${data.slice(0, 10)}) ` +
        `was scheduled outside the Governor in tx ${log.transactionHash}`,
    );
  }
  return problems;
}

export interface VdrReport {
  /** Empty when the stack is wired and administered as deployVdr leaves it. */
  problems: string[];
  upgrades: string[];
  /** False before registerVdr, when the stack must also be fresh. */
  registered: boolean;
}

export async function vetVdr(p: VetParams): Promise<VdrReport> {
  const problems: string[] = [];
  const upgrades: string[] = [];
  const info = await ethers.getContractAt("KanonVdrInfo", p.info);
  const regs = await info.registries();
  const governance = await info.governance();
  const entry = await kanonEntry(p.kanonTimelock, p.fromBlock);
  const want: Record<RoleName, string> = {
    DEFAULT_ADMIN: getAddress(p.kanonTimelock),
    UPGRADER: getAddress(p.kanonTimelock),
    CONFIG: getAddress(p.kanonTimelock),
    GOVERNANCE: getAddress(governance.timelock),
    PAUSER: getAddress(p.pauser),
  };
  const targets: Record<keyof typeof CONTRACTS, string> = {
    info: p.info,
    orgRegistry: regs.orgRegistry,
    didRegistry: regs.didRegistry,
    schemaRegistry: regs.schemaRegistry,
    credDefRegistry: regs.credDefRegistry,
    revocationRegistry: regs.revocationRegistry,
  };

  let audited = true;
  for (const [label, fqn] of Object.entries(CONTRACTS) as [keyof typeof CONTRACTS, string][]) {
    const address = targets[label];
    const proxy = await vetProxy(label, address, fqn, entry);
    problems.push(...proxy.problems);
    upgrades.push(...proxy.upgrades);
    const impl = await implementationOf(address);
    if (impl === null || !(await runsBuild(impl, fqn))) audited = false;
    if ((await ethers.provider.getCode(address)) === "0x") continue;
    const holders = await roleHolders(address, entry.fromBlock);
    for (const role of ROLE_NAMES) {
      const got = [...(holders.get(ROLE_IDS[role]) ?? new Set<string>())];
      if (got.length !== 1 || got[0] !== want[role]) {
        problems.push(`${label} ${address}: ${role} held by [${got.join(", ")}], expected [${want[role]}]`);
      }
    }
    const expected = new Map(ROLE_NAMES.map((role) => [ROLE_IDS[role], { name: role, holder: want[role] }]));
    problems.push(...(await vetRoleHistory(label, address, expected, entry)));
  }

  // the dependency getters only exist on the audited build
  const policy = p.policy ?? GOVERNANCE_POLICY;
  if (audited) {
    problems.push(...(await vetDependencies(regs)));
    const grace = await (await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry)).graceSeconds();
    if (grace > policy.maxGraceSeconds) {
      problems.push(`revocationRegistry ${regs.revocationRegistry}: graceSeconds() is ${grace}, policy allows at most ${policy.maxGraceSeconds}`);
    }
  }
  problems.push(...(await vetVerifier(regs.revocationRegistry, entry.fromBlock)));
  problems.push(...(await vetGovernance(governance, "vdr", policy, entry.fromBlock)));
  const name = await info.vdrName().catch(() => "");
  const g = { governor: governance.governor, timelock: governance.timelock, membership: governance.membership };
  problems.push(...(await vetOverlap(p.resolver, name, p.info, { ...targets, ...g })));
  const registered = await isRegistered(p.resolver, name, p.info);
  if (!registered && audited) problems.push(...(await vetFresh(targets, entry, governance.timelock)));
  return { problems, upgrades, registered };
}

async function isRegistered(resolverAddress: string, name: string, info: string): Promise<boolean> {
  const resolver = await ethers.getContractAt("KanonResolverRegistry", resolverAddress);
  if (name === "" || !(await resolver.exists(name).catch(() => false))) return false;
  return getAddress(await resolver.infoOf(name)) === getAddress(info);
}

const FRESH_EVENTS = new ethers.Interface([
  "event VerifierSet(uint32 indexed circuit, address verifier, bytes32 vkeyHash, bool isDev)",
  "event ActiveCircuitSet(uint32 from, uint32 to)",
]);

/**
 * Before registerVdr nothing may have happened to the stack except its proxy constructors and Kanon proposals, so no
 * state is left from a bootstrap that held a role for a while: one org (the governance org, administered by the VDR
 * timelock), no DIDs, schemas, cred defs or revocation registries, the constructor's verifier only, nothing paused.
 */
async function vetFresh(targets: Record<keyof typeof CONTRACTS, string>, entry: KanonEntry, vdrTimelock: string): Promise<string[]> {
  const problems: string[] = [];
  for (const [label, address] of Object.entries(targets)) {
    const seen = new Set<string>();
    for (const log of await pagedLogs(address, [], entry.fromBlock)) {
      if (seen.has(log.transactionHash)) continue;
      seen.add(log.transactionHash);
      const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
      if (fromConstructor(receipt, address)) continue;
      if (executedBy(receipt, entry.timelock, address) && (await fromKanonProposal(log.transactionHash, entry))) continue;
      problems.push(`${label} ${address}: changed in tx ${log.transactionHash} before the VDR is registered, outside the proxy constructor and Kanon proposals`);
    }
    if (await (await ethers.getContractAt("KanonRegistryBase", address)).paused()) problems.push(`${label} ${address}: paused`);
  }

  const orgs = await ethers.getContractAt("KanonOrgRegistry", targets.orgRegistry);
  const registered = await pagedLogs(targets.orgRegistry, [orgs.interface.getEvent("OrgRegistered").topicHash], entry.fromBlock);
  if (registered.length !== 1) problems.push(`orgRegistry ${targets.orgRegistry}: ${registered.length} orgs registered, expected only the governance org`);
  const admin = getAddress((await orgs.getOrg(await orgs.governanceOrgId())).admin);
  if (admin !== getAddress(vdrTimelock)) {
    problems.push(`orgRegistry ${targets.orgRegistry}: the governance org admin is ${admin}, expected the VDR timelock ${vdrTimelock}`);
  }
  if (!(await (await ethers.getContractAt("KanonDidRegistry", targets.didRegistry)).didApprovalRequired())) {
    problems.push(`didRegistry ${targets.didRegistry}: didApprovalRequired() is false, expected true`);
  }

  const revocations = targets.revocationRegistry;
  for (const log of await pagedLogs(revocations, [FRESH_EVENTS.getEvent("VerifierSet")!.topicHash], entry.fromBlock)) {
    const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
    if (fromConstructor(receipt, revocations)) continue;
    const circuit = FRESH_EVENTS.parseLog(log)!.args.circuit as bigint;
    problems.push(`revocationRegistry ${revocations}: verifier for circuit ${circuit} set after the proxy constructor in tx ${log.transactionHash}`);
  }
  for (const log of await pagedLogs(revocations, [FRESH_EVENTS.getEvent("ActiveCircuitSet")!.topicHash], entry.fromBlock)) {
    if (fromConstructor(await ethers.provider.getTransactionReceipt(log.transactionHash), revocations)) continue;
    problems.push(`revocationRegistry ${revocations}: active circuit changed after the proxy constructor in tx ${log.transactionHash}`);
  }
  return problems;
}

interface Registries {
  orgRegistry: string;
  didRegistry: string;
  schemaRegistry: string;
  credDefRegistry: string;
  revocationRegistry: string;
}

/** The org, DID and cred def pointers each registry stores at initialize decide who it trusts, and nothing else shows them. */
async function vetDependencies(regs: Registries): Promise<string[]> {
  const problems: string[] = [];
  const expect = (label: string, field: string, got: string, want: string): void => {
    if (getAddress(got) !== getAddress(want)) problems.push(`${label}: dependencies() ${field} is ${got}, expected ${want}`);
  };
  const dids = await ethers.getContractAt("KanonDidRegistry", regs.didRegistry);
  const schemas = await ethers.getContractAt("KanonSchemaRegistry", regs.schemaRegistry);
  const credDefs = await ethers.getContractAt("KanonCredDefRegistry", regs.credDefRegistry);
  const revocations = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
  expect(`didRegistry ${regs.didRegistry}`, "orgs", await dids.dependencies(), regs.orgRegistry);
  expect(`schemaRegistry ${regs.schemaRegistry}`, "orgs", await schemas.dependencies(), regs.orgRegistry);
  const cd = await credDefs.dependencies();
  expect(`credDefRegistry ${regs.credDefRegistry}`, "orgs", cd.orgs, regs.orgRegistry);
  expect(`credDefRegistry ${regs.credDefRegistry}`, "schemas", cd.schemas, regs.schemaRegistry);
  expect(`credDefRegistry ${regs.credDefRegistry}`, "dids", cd.dids, regs.didRegistry);
  const rv = await revocations.dependencies();
  expect(`revocationRegistry ${regs.revocationRegistry}`, "orgs", rv.orgs, regs.orgRegistry);
  expect(`revocationRegistry ${regs.revocationRegistry}`, "dids", rv.dids, regs.didRegistry);
  expect(`revocationRegistry ${regs.revocationRegistry}`, "credDefs", rv.credDefs, regs.credDefRegistry);
  if (!(await runsLibraryBuild(rv.hasher, HASHER_FQN))) {
    problems.push(`revocationRegistry ${regs.revocationRegistry}: hasher ${rv.hasher} is not the audited ${HASHER_FQN} build`);
  }
  const zeroRoot = await revocations.zeroRoot();
  if (zeroRoot !== ZERO_ROOT) problems.push(`revocationRegistry ${regs.revocationRegistry}: zeroRoot() is ${zeroRoot}, expected ${ZERO_ROOT}`);
  return problems;
}

const CIRCUIT_EVENTS = new ethers.Interface([
  "event VerifierSet(uint32 indexed circuit, address verifier, bytes32 vkeyHash, bool isDev)",
  "event RevocationRegistryCreated(bytes32 indexed credDefKey, bytes16 indexed issuerOrgId, bytes16 indexed credDefId, uint32 circuit)",
]);

/**
 * A revocation registry keeps the circuit it was created with, so every circuit that has a verifier or a registry is
 * vetted, not only the active one.
 */
async function vetVerifier(revocationRegistry: string, fromBlock: number): Promise<string[]> {
  const revocations = await ethers.getContractAt("KanonRevocationRegistry", revocationRegistry);
  const active = await revocations.activeCircuit().catch(() => 0n);
  const circuits = new Set<bigint>([BigInt(active)]);
  const topics = [CIRCUIT_EVENTS.getEvent("VerifierSet")!.topicHash, CIRCUIT_EVENTS.getEvent("RevocationRegistryCreated")!.topicHash];
  for (const log of await pagedLogs(revocationRegistry, [topics], fromBlock)) {
    circuits.add(BigInt(CIRCUIT_EVENTS.parseLog(log)!.args.circuit as bigint));
  }
  const problems: string[] = [];
  for (const circuit of circuits) problems.push(...(await vetCircuitVerifier(revocations, circuit, circuit === BigInt(active))));
  return problems;
}

/**
 * IS_DEV and VKEY_HASH are self-reported labels, so the verifier must also be the audited build, and that build's key
 * points must be the vkey.json whose keccak256 is VKEY_HASH. Members compare VKEY_HASH with the trusted setup transcript.
 */
async function vetCircuitVerifier(revocations: KanonRevocationRegistry, circuit: bigint, active: boolean): Promise<string[]> {
  const verifierAddress = await revocations.verifierOf(circuit).catch(() => ZeroAddress);
  if (verifierAddress === ZeroAddress) return [`revocationRegistry: no verifier for the ${active ? "active " : ""}circuit ${circuit}`];
  if (!(await runsBuild(verifierAddress, VERIFIER_FQN))) {
    return [`revocationRegistry: verifier ${verifierAddress} for circuit ${circuit} is not the audited ${VERIFIER_FQN} build`];
  }
  const verifier = await ethers.getContractAt("IKanonNrVerifier", verifierAddress);
  const tracked = trackedCircuit();
  const problems = verifierKeyMismatches(await verifierBuild(), tracked).map((p) => `revocationRegistry: ${p}`);
  const vkeyHash = (await verifier.VKEY_HASH()).toLowerCase();
  if (vkeyHash !== tracked.vkeyHash) {
    problems.push(`revocationRegistry: verifier VKEY_HASH ${vkeyHash} is not the circom/v2/manifest.json ${tracked.vkeyHash}`);
  }
  const chainId = (await ethers.provider.getNetwork()).chainId;
  if (vkeyHash === DEV_VKEY_HASH && !DEV_CHAIN_IDS.includes(chainId)) {
    problems.push(`revocationRegistry: verifier ${verifierAddress} verifies with the dev setup key, refused on chain ${chainId}`);
  }
  try {
    requireVerifierAllowed(await verifier.IS_DEV(), chainId);
  } catch (err) {
    problems.push(`revocationRegistry: ${(err as Error).message}`);
  }
  return problems;
}

/** Vets a Governor, timelock and membership triple. `prefix` is "vdr" or "kanon" and starts every message. */
export async function vetGovernance(g: Governance, prefix: string, policy: GovernancePolicy, fromBlock = 0): Promise<string[]> {
  const problems: string[] = [];
  const timelock = getAddress(g.timelock);
  const want: Record<keyof typeof TIMELOCK_ROLES, string[]> = {
    DEFAULT_ADMIN: [timelock],
    PROPOSER: [getAddress(g.governor)],
    EXECUTOR: [ZeroAddress],
    CANCELLER: [],
  };
  problems.push(
    ...(await createdInWindow(`${prefix}Timelock`, timelock, fromBlock)),
    ...(await createdInWindow(`${prefix}Governor`, g.governor, fromBlock)),
    ...(await createdInWindow(`${prefix}Membership`, g.membership, fromBlock)),
  );
  if (await runsBuild(timelock, TIMELOCK_FQN)) {
    problems.push(...(await foreignTimelockRoleChanges(`${prefix}Timelock`, timelock, fromBlock)));
    const holders = await roleHolders(timelock, fromBlock);
    for (const [role, roleId] of Object.entries(TIMELOCK_ROLES) as [keyof typeof TIMELOCK_ROLES, string][]) {
      const got = [...(holders.get(roleId) ?? new Set<string>())].sort();
      if (got.join() !== want[role].join()) {
        problems.push(`${prefix}Timelock ${timelock}: ${role} held by [${got.join(", ")}], expected [${want[role].join(", ")}]`);
      }
    }
    const minDelay = await (await ethers.getContractAt("KanonTimelockV2", timelock)).getMinDelay();
    if (minDelay < policy.minTimelockDelay || minDelay > policy.maxTimelockDelay) {
      problems.push(
        `${prefix}Timelock ${timelock}: getMinDelay() is ${minDelay}, policy allows ${policy.minTimelockDelay} to ${policy.maxTimelockDelay}`,
      );
    }
    problems.push(...(await strayOperations(timelock, g.governor, `${prefix}Timelock`, fromBlock)));
  } else {
    problems.push(`${prefix}Timelock ${timelock}: not the audited ${TIMELOCK_FQN} build`);
  }

  problems.push(...(await vetMembership(g.membership, timelock, prefix)));

  if (!(await runsBuild(g.governor, GOVERNOR_FQN))) {
    problems.push(`${prefix}Governor ${g.governor}: not the audited ${GOVERNOR_FQN} build`);
    return problems;
  }
  const governor = await ethers.getContractAt("KanonGovernor", g.governor);
  const [govTimelock, govToken] = await Promise.all([governor.timelock(), governor.token()]);
  if (getAddress(govTimelock) !== timelock) problems.push(`${prefix}Governor ${g.governor}: timelock() is ${govTimelock}, expected ${timelock}`);
  if (getAddress(govToken) !== getAddress(g.membership)) {
    problems.push(`${prefix}Governor ${g.governor}: token() is ${govToken}, expected ${g.membership}`);
  }
  const [delay, period, quorum, threshold] = await Promise.all([
    governor.votingDelay(),
    governor.votingPeriod(),
    governor["quorumNumerator()"](),
    governor.proposalThreshold(),
  ]);
  if (threshold !== 1n) problems.push(`${prefix}Governor ${g.governor}: proposalThreshold() is ${threshold}, expected 1`);
  if (quorum < policy.minQuorumPercent || quorum > policy.maxQuorumPercent) {
    problems.push(
      `${prefix}Governor ${g.governor}: quorum is ${quorum} percent, policy allows ${policy.minQuorumPercent} to ${policy.maxQuorumPercent}`,
    );
  }
  if (delay > policy.maxVotingDelay) {
    problems.push(`${prefix}Governor ${g.governor}: votingDelay() is ${delay} blocks, policy allows at most ${policy.maxVotingDelay}`);
  }
  if (period < policy.minVotingPeriod || period > policy.maxVotingPeriod) {
    problems.push(
      `${prefix}Governor ${g.governor}: votingPeriod() is ${period} blocks, policy allows ${policy.minVotingPeriod} to ${policy.maxVotingPeriod}`,
    );
  }
  return problems;
}

async function vetMembership(address: string, timelock: string, prefix: string): Promise<string[]> {
  if (!(await runsBuild(address, MEMBERSHIP_FQN))) return [`${prefix}Membership ${address}: not the audited ${MEMBERSHIP_FQN} build`];
  const problems: string[] = [];
  const membership = await ethers.getContractAt("KanonMembership", address);
  const owner = getAddress(await membership.owner());
  if (owner !== timelock) problems.push(`${prefix}Membership ${address}: owner() is ${owner}, expected ${timelock}`);
  const pendingOwner = getAddress(await membership.pendingOwner());
  if (pendingOwner !== ZeroAddress) problems.push(`${prefix}Membership ${address}: pendingOwner() is ${pendingOwner}, expected none`);
  const latest = await ethers.provider.getBlockNumber();
  const members = await membership.getPastTotalSupply(latest - 1);
  if (members < MIN_MEMBERS) problems.push(`${prefix}Membership ${address}: ${members} members, expected at least ${MIN_MEMBERS}`);
  return problems;
}

/** Current members, rebuilt from Transfer events, for members to compare with the list they expect. */
export async function membersOf(membership: string, fromBlock = 0): Promise<string[]> {
  const transfer = id("Transfer(address,address,uint256)");
  const holders = new Map<bigint, string>();
  for (const log of await pagedLogs(membership, [transfer], fromBlock)) {
    const to = getAddress(ethers.dataSlice(log.topics[2], 12));
    const tokenId = BigInt(log.topics[3]);
    if (to === ZeroAddress) holders.delete(tokenId);
    else holders.set(tokenId, to);
  }
  return [...holders.values()];
}

export async function describeGovernance(g: Governance, prefix: string, fromBlock = 0): Promise<string[]> {
  const governor = await ethers.getContractAt("KanonGovernor", g.governor);
  const timelock = await ethers.getContractAt("KanonTimelockV2", g.timelock);
  const read = async <T>(f: () => Promise<T>): Promise<string> => f().then(String, () => "unreadable");
  return [
    `${prefix} members: ${(await membersOf(g.membership, fromBlock)).join(", ")}`,
    `${prefix} votingDelay ${await read(() => governor.votingDelay())} blocks, votingPeriod ${await read(() => governor.votingPeriod())} blocks, ` +
      `quorum ${await read(() => governor["quorumNumerator()"]())} percent, proposalThreshold ${await read(() => governor.proposalThreshold())}, ` +
      `timelock delay ${await read(() => timelock.getMinDelay())} s`,
  ];
}

const STATUS_NAMES = ["NONE", "PENDING", "APPROVED", "SUSPENDED", "REVOKED", "ARCHIVED"] as const;

/** The governance org DID comes after registerVdr (requirements section 16.1 step 7), so it is shown, not required. */
export async function describeVdr(info: string): Promise<string[]> {
  const regs = await (await ethers.getContractAt("KanonVdrInfo", info)).registries();
  const revocations = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
  const grace = await revocations.graceSeconds().then(String, () => "unreadable");
  const orgs = await ethers.getContractAt("KanonOrgRegistry", regs.orgRegistry);
  const dids = await ethers.getContractAt("KanonDidRegistry", regs.didRegistry);
  const governanceDid = await orgs.governanceOrgId().then(
    async (orgId) => `${orgId} ${STATUS_NAMES[Number((await dids.stateOf(orgId)).didStatus)]}`,
    () => "unreadable",
  );
  return [`vdr revocation graceSeconds ${grace} s`, `vdr governance org DID ${governanceDid}`];
}

export async function describeVerifier(info: string): Promise<string> {
  const regs = await (await ethers.getContractAt("KanonVdrInfo", info)).registries();
  const revocations = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
  const verifier = await revocations
    .verifierOf(await revocations.activeCircuit())
    .then(async (address) => {
      const v = await ethers.getContractAt("IKanonNrVerifier", address);
      return `${address} VKEY_HASH ${await v.VKEY_HASH()} IS_DEV ${await v.IS_DEV()}`;
    })
    .catch(() => "unreadable");
  return `vdr verifier ${verifier}, compare VKEY_HASH with the published trusted setup transcript`;
}

/** SC-010: no address of the proposed stack may already belong to another registered VDR. */
async function vetOverlap(resolverAddress: string, name: string, info: string, candidate: Record<string, string>): Promise<string[]> {
  const resolver = await ethers.getContractAt("KanonResolverRegistry", resolverAddress);
  const used = new Map<string, string>();
  const count = await resolver.vdrCount();
  for (let i = 0n; i < count; i++) {
    const other = await resolver.nameAt(i);
    const otherInfo = getAddress(await resolver.infoOf(other));
    if (other === name && otherInfo === getAddress(info)) continue;
    used.set(otherInfo, other);
    try {
      const o = await ethers.getContractAt("KanonVdrInfo", otherInfo);
      const [r, g] = await Promise.all([o.registries(), o.governance()]);
      for (const a of [r.orgRegistry, r.didRegistry, r.schemaRegistry, r.credDefRegistry, r.revocationRegistry, g.governor, g.timelock, g.membership]) {
        used.set(getAddress(a), other);
      }
    } catch {
      continue;
    }
  }
  const problems: string[] = [];
  const own = id(name);
  for (const [label, address] of Object.entries(candidate)) {
    const other = used.get(getAddress(address));
    if (other !== undefined) {
      problems.push(`${label} ${address}: already used by VDR ${other}`);
      continue;
    }
    const claimed = await resolver.claimedBy(address).catch(() => ZeroHash);
    if (claimed !== ZeroHash && claimed !== own) problems.push(`${label} ${address}: claimed in the resolver by name hash ${claimed}`);
  }
  return problems;
}

async function main(): Promise<void> {
  const params: VetParams = {
    info: process.env.KANON_VET_INFO ?? "",
    kanonTimelock: process.env.KANON_VET_KANON_TIMELOCK ?? "",
    pauser: process.env.KANON_VET_PAUSER ?? "",
    resolver: process.env.KANON_VET_RESOLVER ?? "",
    fromBlock: vetFromBlock(),
  };
  if (!params.info || !params.kanonTimelock || !params.pauser || !params.resolver) {
    throw new Error("set KANON_VET_INFO, KANON_VET_KANON_TIMELOCK, KANON_VET_PAUSER and KANON_VET_RESOLVER");
  }
  const { vetKanon } = await import("./verify-kanon");
  const kanonPauser = process.env.KANON_VET_KANON_PAUSER ?? params.pauser;
  const requireAllowlist = requiresDeployAllowlist(await chainKind(), (await ethers.provider.getNetwork()).chainId);
  const kanon = await vetKanon({
    resolver: params.resolver,
    kanonTimelock: params.kanonTimelock,
    pauser: kanonPauser,
    requireAllowlist,
    fromBlock: params.fromBlock,
  });
  const info = await ethers.getContractAt("KanonVdrInfo", params.info);
  for (const line of await describeGovernance(await info.governance(), "vdr", params.fromBlock)) console.log(line);
  for (const line of await describeVdr(params.info)) console.log(line);
  console.log(await describeVerifier(params.info));
  const vdr = await vetVdr(params);
  for (const line of [...kanon.upgrades, ...kanon.vdrs, ...vdr.upgrades]) console.log(line);
  if (!vdr.registered) console.log("vdr not registered yet, so the stack must also be fresh");
  const problems = [...kanon.problems, ...vdr.problems];
  for (const problem of problems) console.log(`FAIL ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
  else console.log("ok: every contract is the audited build, administered by the Kanon timelock, and no other VDR uses it");
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
