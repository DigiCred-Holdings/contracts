import { ethers, network } from "hardhat";
import { mine, time } from "@nomicfoundation/hardhat-network-helpers";
import { BytesLike, Provider, Signer, ZeroAddress, getAddress, getCreateAddress } from "ethers";
import { KanonGovernor, KanonMembership, KanonTimelockV2 } from "../../typechain-types";

// Chains where a verifier with IS_DEV() == true may be deployed. Never add 55055 or the production chain.
// KanonRevocationRegistry._devChain holds the same list on chain.
export const DEV_CHAIN_IDS: readonly bigint[] = [31337n, 55056n];

// The retired v1 chain. A v2 chain on the same id gives no EIP-155 replay protection against its old transactions.
export const RETIRED_CHAIN_IDS: readonly bigint[] = [55055n];

export function requireVerifierAllowed(isDev: boolean, chainId: bigint): void {
  if (isDev && !DEV_CHAIN_IDS.includes(chainId)) {
    throw new Error(`refusing a dev KNR-2 verifier (IS_DEV) on chain ${chainId}, it is not in DEV_CHAIN_IDS`);
  }
}

// TSTORE 1 at key 0, TLOAD it, MSTORE at 0, MCOPY to 32 and return that word. Needs PUSH0 (Shanghai) and
// TSTORE, TLOAD and MCOPY (Cancun), which the v2 contracts are compiled for.
export const CANCUN_PROBE = "0x60015f5d5f5c5f5260205f60205e60206020f3";

export async function requireDeployableChain(provider: Pick<Provider, "getNetwork" | "call">): Promise<bigint> {
  const { chainId } = await provider.getNetwork();
  if (RETIRED_CHAIN_IDS.includes(chainId)) {
    throw new Error(`refusing to deploy Kanon v2 on chain ${chainId}, it is the retired v1 chain id`);
  }
  let out: string;
  try {
    out = await provider.call({ data: CANCUN_PROBE });
  } catch (err) {
    throw new Error(`chain ${chainId} lacks Cancun (PUSH0, TSTORE, MCOPY), refusing to deploy Kanon v2: ${String(err)}`);
  }
  if (out.toLowerCase() !== "0x" + "00".repeat(31) + "01") throw new Error(`chain ${chainId} gave ${out} for the Cancun probe, refusing to deploy Kanon v2`);
  return chainId;
}

// mirrors KanonGovernor.MIN_MEMBERS, KanonGovernor.MIN_FOR_VOTES and KanonMembership.MIN_MEMBERS
export const MIN_MEMBERS = 3;
export const MIN_FOR_VOTES = 2;

export function requireMinMembers(members: readonly string[]): void {
  const unique = new Set(members.map((m) => getAddress(m)));
  if (unique.size < MIN_MEMBERS) {
    throw new Error(`governance needs at least ${MIN_MEMBERS} distinct members, got ${unique.size}`);
  }
}

export interface VotingParams {
  votingDelay: number;
  votingPeriod: number;
  quorumPercent: number;
  timelockDelay: number;
}

export interface GovernanceParams extends VotingParams {
  name: string;
  symbol: string;
  members: string[];
}

export interface GovernanceDeployment {
  membership: KanonMembership;
  timelock: KanonTimelockV2;
  governor: KanonGovernor;
}

/**
 * The deployer never holds a role: the membership mints its members in its constructor and is owned by the timelock
 * from the start, and the timelock has no admin but itself, with the Governor as its only proposer. Both addresses are
 * predicted from the deployer nonce, since the membership needs the timelock and the timelock needs the Governor.
 */
export async function deployGovernance(p: GovernanceParams): Promise<GovernanceDeployment> {
  requireMinMembers(p.members);
  const [deployer] = await ethers.getSigners();
  const from = await deployer.getAddress();
  const nonce = await deployer.getNonce("pending");
  const predicted = {
    membership: getCreateAddress({ from, nonce }),
    timelock: getCreateAddress({ from, nonce: nonce + 1 }),
    governor: getCreateAddress({ from, nonce: nonce + 2 }),
  };

  const membership = await ethers.deployContract("KanonMembership", [
    `${p.name} Membership`,
    p.symbol,
    predicted.timelock,
    p.members,
  ]);
  await membership.waitForDeployment();
  const timelock = await ethers.deployContract("KanonTimelockV2", [
    p.timelockDelay,
    [predicted.governor],
    [ZeroAddress],
    ZeroAddress,
  ]);
  await timelock.waitForDeployment();
  const governor = await ethers.deployContract("KanonGovernor", [
    `${p.name} Governor`,
    predicted.membership,
    predicted.timelock,
    p.votingDelay,
    p.votingPeriod,
    p.quorumPercent,
  ]);
  await governor.waitForDeployment();

  const got = {
    membership: await membership.getAddress(),
    timelock: await timelock.getAddress(),
    governor: await governor.getAddress(),
  };
  for (const key of Object.keys(predicted) as (keyof typeof predicted)[]) {
    if (getAddress(got[key]) !== getAddress(predicted[key])) {
      throw new Error(`${key} deployed at ${got[key]}, not the predicted ${predicted[key]}, another tx used the deployer nonce`);
    }
  }

  return {
    membership: membership as unknown as KanonMembership,
    timelock: timelock as unknown as KanonTimelockV2,
    governor: governor as unknown as KanonGovernor,
  };
}

export const DEPLOY_ALLOWLIST_ADDRESS = "0x0000000000000000000000000000000000008888";

export async function hasDeployAllowlist(): Promise<boolean> {
  return (await ethers.provider.getCode(DEPLOY_ALLOWLIST_ADDRESS)) !== "0x";
}

/** Fails before anything is deployed when the bootstrap signer can't hand the allowlist over afterwards. */
export async function requireDeployAllowlistOwner(): Promise<void> {
  if (!(await hasDeployAllowlist())) return;
  const [deployer] = await ethers.getSigners();
  const allowlist = await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS);
  const owner = getAddress(await allowlist.owner());
  if (owner !== getAddress(await deployer.getAddress())) {
    throw new Error(`deploy allowlist ${DEPLOY_ALLOWLIST_ADDRESS} is owned by ${owner}, not the deploying signer`);
  }
}

/** Returns false when the chain has no allowlist at 0x...8888 (hardhat). */
export async function handOverDeployAllowlist(timelock: string): Promise<boolean> {
  if (!(await hasDeployAllowlist())) return false;
  const allowlist = await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS);
  await (await allowlist.transferOwnership(timelock)).wait();
  const owner = getAddress(await allowlist.owner());
  if (owner !== getAddress(timelock)) throw new Error(`deploy allowlist owner is ${owner} after handover, expected ${timelock}`);
  return true;
}

export type ChainKind = "dev" | "real";

function pollMs(): number {
  return Number(process.env.KANON_CHAIN_POLL_MS ?? 1000);
}

/** Same test as hardhat-network-helpers, which throws OnlyHardhatNetworkError on anything else. */
export async function chainKind(): Promise<ChainKind> {
  if (network.name === "hardhat") return "dev";
  const version = String(await ethers.provider.send("web3_clientVersion", [])).toLowerCase();
  return version.startsWith("hardhatnetwork") || version.startsWith("anvil") ? "dev" : "real";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntilAfterBlock(block: bigint, kind: ChainKind): Promise<void> {
  for (;;) {
    const current = BigInt(await ethers.provider.getBlockNumber());
    if (current > block) return;
    if (kind === "dev") await mine(block - current + 1n);
    else await sleep(pollMs());
  }
}

// QBFT block timestamps can lag wall-clock time, so a real chain waits on block time, not on a sleep.
async function waitUntilTimestamp(eta: bigint, kind: ChainKind): Promise<void> {
  for (;;) {
    const latest = await ethers.provider.getBlock("latest");
    if (latest === null) throw new Error("no latest block");
    if (BigInt(latest.timestamp) >= eta) return;
    if (kind === "dev") await time.increaseTo(eta);
    else await sleep(pollMs());
  }
}

/**
 * OZ Governor refuses this description from anyone but `proposer`, so another member can't submit the same proposal
 * first and then cancel it while Pending to burn its id.
 */
export function withProposer(description: string, proposer: string): string {
  const suffix = `#proposer=${getAddress(proposer).toLowerCase()}`;
  return description.endsWith(suffix) ? description : `${description}${suffix}`;
}

/** Hardhat and anvil fast-forward with hardhat_mine and evm_increaseTime. A real chain (Besu) polls until blocks pass. */
export async function proposeAndExecute(
  governor: KanonGovernor,
  targets: string[],
  values: bigint[],
  calldatas: BytesLike[],
  description: string,
  voters: Signer[],
  kind?: ChainKind,
): Promise<bigint> {
  const chain = kind ?? (await chainKind());
  if (new Set(await Promise.all(voters.map((v) => v.getAddress()))).size < MIN_FOR_VOTES) {
    throw new Error(`proposeAndExecute needs at least ${MIN_FOR_VOTES} distinct voters`);
  }
  const bound = withProposer(description, await voters[0].getAddress());
  const descriptionHash = ethers.id(bound);
  const proposalId = await governor.hashProposal(targets, values, calldatas, descriptionHash);

  await (await governor.connect(voters[0]).propose(targets, values, calldatas, bound)).wait();
  await waitUntilAfterBlock(await governor.proposalSnapshot(proposalId), chain);
  for (const voter of voters) {
    await (await governor.connect(voter).castVote(proposalId, 1)).wait();
  }
  await waitUntilAfterBlock(await governor.proposalDeadline(proposalId), chain);

  await (await governor.queue(targets, values, calldatas, descriptionHash)).wait();
  await waitUntilTimestamp((await governor.proposalEta(proposalId)) + 1n, chain);
  await (await governor.execute(targets, values, calldatas, descriptionHash)).wait();
  return proposalId;
}
