import { ethers } from "hardhat";
import { getAddress, id, ZeroAddress, ZeroHash } from "ethers";
import { DEPLOY_ALLOWLIST_ADDRESS, V1_ALLOWLIST_CODE_HASH, chainKind, hasDeployAllowlist, requiresDeployAllowlist, runsV1Allowlist } from "./lib";
import { vetAllowlist } from "./verify-allowlist";
import {
  GOVERNANCE_POLICY,
  GovernancePolicy,
  describeGovernance,
  executedBy,
  executedUpgrade,
  fromKanonProposal,
  kanonEntry,
  pagedLogs,
  roleHolders,
  runsBuild,
  vetFromBlock,
  vetGovernance,
  vetProxy,
  vetRoleHistory,
} from "./verify-vdr";

// Every VDR's DEFAULT_ADMIN, UPGRADER and CONFIG, the resolver and the deploy allowlist hang off the Kanon timelock,
// so members check the Kanon root itself after bootstrap, after removing the bootstrap deployer, and before trusting
// the timelock address verify-vdr takes as input.

const RESOLVER_FQN = "contracts/v2/resolver/KanonResolverRegistry.sol:KanonResolverRegistry";
const TIMELOCK_FQN = "contracts/v2/governance/KanonTimelockV2.sol:KanonTimelockV2";
const PROPOSER_ROLE = id("PROPOSER_ROLE");
const UPGRADED = id("Upgraded(address)");

const RESOLVER_ROLES = {
  DEFAULT_ADMIN: ZeroHash,
  REGISTRAR: id("kanon.v2.REGISTRAR_ROLE"),
  UPGRADER: id("kanon.v2.UPGRADER_ROLE"),
  PAUSER: id("kanon.v2.PAUSER_ROLE"),
} as const;

export interface KanonVetParams {
  resolver: string;
  kanonTimelock: string;
  pauser: string;
  policy?: GovernancePolicy;
  /** False on hardhat, anvil and the dev chain, which have no genesis allowlist. */
  requireAllowlist?: boolean;
  /** see pagedLogs in verify-vdr.ts */
  fromBlock?: number;
}

export interface KanonReport {
  problems: string[];
  governor: string | null;
  membership: string | null;
  allowlistImplementations: string[];
  /** Resolver upgrades Kanon proposals made, for members to match with those proposals. */
  upgrades: string[];
  /** Every registerVdr the resolver ran, for members to match with their proposals. */
  vdrs: string[];
}

export async function vetKanon(p: KanonVetParams): Promise<KanonReport> {
  const problems: string[] = [];
  const timelock = getAddress(p.kanonTimelock);
  const from = p.fromBlock ?? 0;
  let governor: string | null = null;
  let membership: string | null = null;

  if (!(await runsBuild(timelock, TIMELOCK_FQN))) {
    problems.push(`kanonTimelock ${timelock}: not the audited ${TIMELOCK_FQN} build`);
  } else {
    const proposers = [...((await roleHolders(timelock, from)).get(PROPOSER_ROLE) ?? new Set<string>())];
    if (proposers.length !== 1) {
      problems.push(`kanonTimelock ${timelock}: PROPOSER held by [${proposers.join(", ")}], expected exactly the Kanon Governor`);
    } else {
      governor = proposers[0];
      membership = getAddress(await (await ethers.getContractAt("KanonGovernor", governor)).token().catch(() => ZeroAddress));
      problems.push(...(await vetGovernance({ governor, timelock, membership }, "kanon", p.policy ?? GOVERNANCE_POLICY, from)));
    }
  }

  const entry = await kanonEntry(timelock, from);
  const resolverProxy = await vetProxy("resolver", p.resolver, RESOLVER_FQN, entry);
  problems.push(...resolverProxy.problems);
  const holders = await roleHolders(p.resolver, from);
  const want: Record<keyof typeof RESOLVER_ROLES, string> = {
    DEFAULT_ADMIN: timelock,
    REGISTRAR: timelock,
    UPGRADER: timelock,
    PAUSER: getAddress(p.pauser),
  };
  for (const [role, roleId] of Object.entries(RESOLVER_ROLES) as [keyof typeof RESOLVER_ROLES, string][]) {
    const got = [...(holders.get(roleId) ?? new Set<string>())];
    if (got.length !== 1 || got[0] !== want[role]) {
      problems.push(`resolver ${p.resolver}: ${role} held by [${got.join(", ")}], expected [${want[role]}]`);
    }
  }
  const expected = new Map(
    (Object.entries(RESOLVER_ROLES) as [keyof typeof RESOLVER_ROLES, string][]).map(([role, roleId]) => [roleId, { name: role, holder: want[role] }]),
  );
  problems.push(...(await vetRoleHistory("resolver", p.resolver, expected, entry)));

  const vdrs: string[] = [];
  const resolver = await ethers.getContractAt("KanonResolverRegistry", p.resolver);
  for (const log of await pagedLogs(p.resolver, [resolver.interface.getEvent("VdrRegistered").topicHash], from)) {
    const { name, info } = resolver.interface.parseLog(log)!.args;
    const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
    const byKanon = executedBy(receipt, timelock, p.resolver) && (await fromKanonProposal(log.transactionHash, entry));
    if (byKanon) vdrs.push(`resolver ${p.resolver}: registered VDR ${name} at ${info} by a Kanon proposal in tx ${log.transactionHash}`);
    else problems.push(`resolver ${p.resolver}: registered VDR ${name} at ${info} outside a Kanon proposal in tx ${log.transactionHash}`);
  }

  const allowlistImplementations: string[] = [];
  if (await hasDeployAllowlist()) {
    problems.push(...(await vetAllowlist(timelock)).problems);
    // the v1 AccountPermissions has no upgrade, so skip paging through every block of 55055 for Upgraded logs
    // block 0, not `from`: the genesis allowlist predates the deploy, and an upgrade before it still counts
    const logs = (await runsV1Allowlist()) ? [] : await pagedLogs(DEPLOY_ALLOWLIST_ADDRESS, [UPGRADED]);
    for (const log of logs) {
      const impl = getAddress(ethers.dataSlice(log.topics[1], 12));
      allowlistImplementations.push(impl);
      const receipt = await ethers.provider.getTransactionReceipt(log.transactionHash);
      const byKanon =
        receipt !== null &&
        executedUpgrade(receipt, timelock, DEPLOY_ALLOWLIST_ADDRESS, impl) &&
        (await fromKanonProposal(log.transactionHash, entry));
      if (!byKanon) problems.push(`allowlist ${DEPLOY_ALLOWLIST_ADDRESS}: upgraded to ${impl} outside a Kanon proposal in tx ${log.transactionHash}`);
    }
  } else if (p.requireAllowlist ?? true) {
    problems.push(`allowlist ${DEPLOY_ALLOWLIST_ADDRESS}: no code, the genesis must predeploy it`);
  }
  return { problems, governor, membership, allowlistImplementations, upgrades: resolverProxy.upgrades, vdrs };
}

async function main(): Promise<void> {
  const params: KanonVetParams = {
    resolver: process.env.KANON_VET_RESOLVER ?? "",
    kanonTimelock: process.env.KANON_VET_KANON_TIMELOCK ?? "",
    pauser: process.env.KANON_VET_PAUSER ?? "",
    requireAllowlist: requiresDeployAllowlist(await chainKind(), (await ethers.provider.getNetwork()).chainId),
    fromBlock: vetFromBlock(),
  };
  if (!params.resolver || !params.kanonTimelock || !params.pauser) {
    throw new Error("set KANON_VET_RESOLVER, KANON_VET_KANON_TIMELOCK and KANON_VET_PAUSER");
  }
  const report = await vetKanon(params);
  if (report.governor !== null && report.membership !== null) {
    const g = { governor: report.governor, timelock: params.kanonTimelock, membership: report.membership };
    for (const line of await describeGovernance(g, "kanon", params.fromBlock)) console.log(line);
  }
  if (await runsV1Allowlist()) console.log(`allowlist ${DEPLOY_ALLOWLIST_ADDRESS} runs the v1 AccountPermissions (code hash ${V1_ALLOWLIST_CODE_HASH})`);
  for (const impl of report.allowlistImplementations) console.log(`allowlist upgraded to ${impl}`);
  for (const line of [...report.upgrades, ...report.vdrs]) console.log(line);
  for (const problem of report.problems) console.log(`FAIL ${problem}`);
  if (report.problems.length > 0) process.exitCode = 1;
  else console.log("ok: the Kanon root runs the audited builds and only Kanon governance controls it");
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
