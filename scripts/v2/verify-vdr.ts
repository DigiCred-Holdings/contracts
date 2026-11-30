import hre, { ethers } from "hardhat";
import { getAddress, id, ZeroAddress, ZeroHash } from "ethers";
import { requireVerifierAllowed } from "./lib";

// Pre-vote check for a registerVdr proposal. registerVdr itself can't tell who controls a stack, because a hostile
// contract can answer hasRole however it likes, so Kanon members run this against the proposed info address first.

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const LOG_PAGE = 5000;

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
const MIN_MEMBERS = 3n;
const TIMELOCK_FQN = "contracts/governance/KanonTimelock.sol:KanonTimelock";
const TIMELOCK_ROLES = {
  DEFAULT_ADMIN: ZeroHash,
  PROPOSER: id("PROPOSER_ROLE"),
  EXECUTOR: id("EXECUTOR_ROLE"),
  CANCELLER: id("CANCELLER_ROLE"),
} as const;

export interface VetParams {
  info: string;
  kanonTimelock: string;
  pauser: string;
}

export async function expectedRuntime(fqn: string): Promise<{ code: string; immutables: { start: number; length: number }[] }> {
  const buildInfo = await hre.artifacts.getBuildInfo(fqn);
  if (buildInfo === undefined) throw new Error(`no build info for ${fqn}, run npx hardhat compile`);
  const [source, name] = fqn.split(":");
  const out = buildInfo.output.contracts[source][name].evm.deployedBytecode;
  const immutables = Object.values(out.immutableReferences ?? {}).flat();
  return { code: "0x" + out.object, immutables };
}

export function mask(code: string, refs: { start: number; length: number }[]): string {
  const bytes = ethers.getBytes(code);
  for (const r of refs) bytes.fill(0, r.start, r.start + r.length);
  return ethers.hexlify(bytes);
}

export async function pagedLogs(address: string, topics: (string | string[] | null)[]): Promise<ethers.Log[]> {
  const out: ethers.Log[] = [];
  const latest = await ethers.provider.getBlockNumber();
  for (let from = 0; from <= latest; from += LOG_PAGE) {
    out.push(...(await ethers.provider.getLogs({ address, fromBlock: from, toBlock: Math.min(from + LOG_PAGE - 1, latest), topics })));
  }
  return out;
}

export async function roleHolders(target: string): Promise<Map<string, Set<string>>> {
  const iface = new ethers.Interface([
    "event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)",
    "event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)",
  ]);
  const holders = new Map<string, Set<string>>();
  const logs = await pagedLogs(target, [[iface.getEvent("RoleGranted")!.topicHash, iface.getEvent("RoleRevoked")!.topicHash]]);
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

const TIMELOCK_EVENTS = new ethers.Interface([
  "event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)",
]);
const PROPOSAL_QUEUED = id("ProposalQueued(uint256,uint256)");

/**
 * Every operation the timelock ever scheduled must come from a Governor queue. One scheduled any other way (by a
 * bootstrap PROPOSER that was revoked later) survives the role cleanup and anyone can execute it when it is ready.
 */
export async function strayOperations(timelock: string, governor: string, label: string): Promise<string[]> {
  const problems: string[] = [];
  const contract = await ethers.getContractAt("KanonTimelock", timelock);
  const seen = new Set<string>();
  for (const log of await pagedLogs(timelock, [TIMELOCK_EVENTS.getEvent("CallScheduled")!.topicHash])) {
    const parsed = TIMELOCK_EVENTS.parseLog(log)!;
    const opId = parsed.args.id as string;
    if (seen.has(opId)) continue;
    seen.add(opId);
    const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
    const queued = receipt?.logs.some((l) => getAddress(l.address) === getAddress(governor) && l.topics[0] === PROPOSAL_QUEUED);
    if (queued) continue;
    const state = (await contract.isOperationDone(opId)) ? "executed" : (await contract.isOperationPending(opId)) ? "pending" : "cancelled";
    const data = parsed.args.data as string;
    problems.push(
      `${label} ${timelock}: operation ${opId} (${state}, target ${parsed.args.target as string}, selector ${data.slice(0, 10)}) ` +
        `was scheduled outside the Governor in tx ${log.transactionHash}`,
    );
  }
  return problems;
}

/** Returns every problem found. An empty list means the stack is wired and administered as deployVdr leaves it. */
export async function vetVdr(p: VetParams): Promise<string[]> {
  const problems: string[] = [];
  const info = await ethers.getContractAt("KanonVdrInfo", p.info);
  const regs = await info.registries();
  const vdrTimelock = (await info.governance()).timelock;
  const want: Record<RoleName, string> = {
    DEFAULT_ADMIN: getAddress(p.kanonTimelock),
    UPGRADER: getAddress(p.kanonTimelock),
    CONFIG: getAddress(p.kanonTimelock),
    GOVERNANCE: getAddress(vdrTimelock),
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

  for (const [label, fqn] of Object.entries(CONTRACTS) as [keyof typeof CONTRACTS, string][]) {
    const address = targets[label];
    const slot = await ethers.provider.getStorage(address, IMPLEMENTATION_SLOT);
    const impl = getAddress("0x" + slot.slice(26));
    if (BigInt(slot) === 0n) {
      problems.push(`${label} ${address}: not an ERC-1967 proxy`);
      continue;
    }
    const expected = await expectedRuntime(fqn);
    const onChain = await ethers.provider.getCode(impl);
    if (mask(onChain, expected.immutables) !== mask(expected.code, expected.immutables)) {
      problems.push(`${label} ${address}: implementation ${impl} is not the audited ${fqn} build`);
    }
    const holders = await roleHolders(address);
    for (const role of ROLE_NAMES) {
      const got = [...(holders.get(ROLE_IDS[role]) ?? new Set<string>())];
      if (got.length !== 1 || got[0] !== want[role]) {
        problems.push(`${label} ${address}: ${role} held by [${got.join(", ")}], expected [${want[role]}]`);
      }
    }
  }

  problems.push(...(await vetVdrGovernance(await info.governance())));

  const revocations = await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry);
  const { chainId } = await ethers.provider.getNetwork();
  const circuit = await revocations.activeCircuit().catch(() => 0n);
  const verifierAddress = await revocations.verifierOf(circuit).catch(() => ethers.ZeroAddress);
  if (verifierAddress === ethers.ZeroAddress) {
    problems.push(`revocationRegistry: no verifier for the active circuit ${circuit}`);
  } else {
    const verifier = await ethers.getContractAt("IKanonNrVerifier", verifierAddress);
    try {
      requireVerifierAllowed(await verifier.IS_DEV(), chainId);
    } catch (err) {
      problems.push(`revocationRegistry: ${(err as Error).message}`);
    }
  }
  return problems;
}

interface VdrGovernance {
  governor: string;
  timelock: string;
  membership: string;
}

async function runsBuild(address: string, fqn: string): Promise<boolean> {
  const expected = await expectedRuntime(fqn);
  const onChain = await ethers.provider.getCode(address);
  return onChain !== "0x" && mask(onChain, expected.immutables) === mask(expected.code, expected.immutables);
}

async function vetVdrGovernance(g: VdrGovernance): Promise<string[]> {
  const problems: string[] = [];
  const timelock = getAddress(g.timelock);
  const want: Record<keyof typeof TIMELOCK_ROLES, string[]> = {
    DEFAULT_ADMIN: [timelock],
    PROPOSER: [getAddress(g.governor)],
    EXECUTOR: [ZeroAddress],
    CANCELLER: [],
  };
  if (await runsBuild(timelock, TIMELOCK_FQN)) {
    const holders = await roleHolders(timelock);
    for (const [role, roleId] of Object.entries(TIMELOCK_ROLES) as [keyof typeof TIMELOCK_ROLES, string][]) {
      const got = [...(holders.get(roleId) ?? new Set<string>())].sort();
      if (got.join() !== want[role].join()) {
        problems.push(`vdrTimelock ${timelock}: ${role} held by [${got.join(", ")}], expected [${want[role].join(", ")}]`);
      }
    }
    const timelockContract = await ethers.getContractAt("KanonTimelock", timelock);
    if ((await timelockContract.getMinDelay()) === 0n) problems.push(`vdrTimelock ${timelock}: getMinDelay() is 0`);
    problems.push(...(await strayOperations(timelock, g.governor, "vdrTimelock")));
  } else {
    problems.push(`vdrTimelock ${timelock}: not the audited ${TIMELOCK_FQN} build`);
  }

  problems.push(...(await vetVdrMembership(g.membership, timelock)));

  if (!(await runsBuild(g.governor, GOVERNOR_FQN))) {
    problems.push(`vdrGovernor ${g.governor}: not the audited ${GOVERNOR_FQN} build`);
    return problems;
  }
  const governor = await ethers.getContractAt("KanonGovernor", g.governor);
  const [govTimelock, govToken] = await Promise.all([governor.timelock(), governor.token()]);
  if (getAddress(govTimelock) !== timelock) problems.push(`vdrGovernor ${g.governor}: timelock() is ${govTimelock}, expected ${timelock}`);
  if (getAddress(govToken) !== getAddress(g.membership)) {
    problems.push(`vdrGovernor ${g.governor}: token() is ${govToken}, expected ${g.membership}`);
  }
  return problems;
}

async function vetVdrMembership(address: string, timelock: string): Promise<string[]> {
  if (!(await runsBuild(address, MEMBERSHIP_FQN))) return [`vdrMembership ${address}: not the audited ${MEMBERSHIP_FQN} build`];
  const problems: string[] = [];
  const membership = await ethers.getContractAt("KanonMembership", address);
  const owner = getAddress(await membership.owner());
  if (owner !== timelock) problems.push(`vdrMembership ${address}: owner() is ${owner}, expected ${timelock}`);
  const pendingOwner = getAddress(await membership.pendingOwner());
  if (pendingOwner !== ZeroAddress) problems.push(`vdrMembership ${address}: pendingOwner() is ${pendingOwner}, expected none`);
  const latest = await ethers.provider.getBlockNumber();
  const members = await membership.getPastTotalSupply(latest - 1);
  if (members < MIN_MEMBERS) problems.push(`vdrMembership ${address}: ${members} members, expected at least ${MIN_MEMBERS}`);
  return problems;
}

async function main(): Promise<void> {
  const params: VetParams = {
    info: process.env.KANON_VET_INFO ?? "",
    kanonTimelock: process.env.KANON_VET_KANON_TIMELOCK ?? "",
    pauser: process.env.KANON_VET_PAUSER ?? "",
  };
  if (!params.info || !params.kanonTimelock || !params.pauser) {
    throw new Error("set KANON_VET_INFO, KANON_VET_KANON_TIMELOCK and KANON_VET_PAUSER");
  }
  const problems = await vetVdr(params);
  for (const problem of problems) console.log(`FAIL ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
  else console.log("ok: every contract is the audited build, administered by the Kanon timelock");
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
