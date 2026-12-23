import hre, { ethers } from "hardhat";
import { execFileSync } from "child_process";
import { existsSync, readdirSync } from "fs";
import { join, resolve } from "path";
import { getAddress, isAddress } from "ethers";
import { DEV_CHAIN_IDS, withProposer } from "./lib";
import { implementationOf, runsBuild } from "./verify-vdr";

// UPG-006 and UPG-007: an upgrade proposal names the exact reviewed source it installs, and is only built after the
// storage layout check passed against an upgrade-refs release, the proxy runs that release's build (so the layout
// checked is the layout it has), and the new implementation on chain is this checkout's build.

export const UPGRADEABLE = {
  KanonOrgRegistry: "contracts/v2/registries/KanonOrgRegistry.sol:KanonOrgRegistry",
  KanonDidRegistry: "contracts/v2/registries/KanonDidRegistry.sol:KanonDidRegistry",
  KanonSchemaRegistry: "contracts/v2/registries/KanonSchemaRegistry.sol:KanonSchemaRegistry",
  KanonCredDefRegistry: "contracts/v2/registries/KanonCredDefRegistry.sol:KanonCredDefRegistry",
  KanonRevocationRegistry: "contracts/v2/registries/KanonRevocationRegistry.sol:KanonRevocationRegistry",
  KanonResolverRegistry: "contracts/v2/resolver/KanonResolverRegistry.sol:KanonResolverRegistry",
  KanonVdrInfo: "contracts/v2/resolver/KanonVdrInfo.sol:KanonVdrInfo",
} as const;

export type UpgradeableName = keyof typeof UPGRADEABLE;

export interface UpgradeRequest {
  contract: UpgradeableName;
  proxy: string;
  implementation: string;
  commit: string;
  /** The Kanon resolver. The proxy must be it, or the info or a registry of a VDR registered in it. */
  resolver: string;
  /** The release the layout check used. Required off the dev chains. */
  ref?: UpgradeRef | null;
}

export interface UpgradeRef {
  dir: string;
  name: string;
}

export interface UpgradeProposal {
  targets: string[];
  values: bigint[];
  calldatas: string[];
  description: string;
}

const ROOT = join(__dirname, "..", "..");

function git(...args: string[]): string {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

/** Refuses unless the checkout is clean and at `commit`, so the local build is that commit's build. Returns the full sha. */
export function requireCleanCheckoutAt(commit: string): string {
  const sha = git("rev-parse", "--verify", `${commit}^{commit}`);
  if (git("rev-parse", "HEAD") !== sha) throw new Error(`checkout is at ${git("rev-parse", "HEAD")}, not ${sha}`);
  if (git("status", "--porcelain", "--untracked-files=no") !== "") throw new Error("checkout has uncommitted changes");
  return sha;
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const [x, y] = [pa[i] ?? "", pb[i] ?? ""];
    const diff = /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The release validate-upgrades-v2.sh compares with: KANON_UPGRADE_REF, else the highest version under the refs dir. */
export function resolveUpgradeRef(): UpgradeRef | null {
  const dir = resolve(ROOT, process.env.KANON_UPGRADE_REFS_DIR ?? "upgrade-refs");
  const named = process.env.KANON_UPGRADE_REF ?? "";
  if (named !== "") {
    if (!existsSync(join(dir, named))) throw new Error(`no build-info at ${join(dir, named)}`);
    return { dir, name: named };
  }
  if (!existsSync(dir)) return null;
  const releases = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort(compareVersions);
  return releases.length === 0 ? null : { dir, name: releases[releases.length - 1] };
}

/**
 * Runs validate-upgrades-v2.sh against the release resolveUpgradeRef picks, passed to it explicitly so both use the
 * same one. Off the dev chains it needs a committed upgrade-refs release. Returns that release.
 */
export function requireLayoutCheck(chainId: bigint): UpgradeRef | null {
  const ref = resolveUpgradeRef();
  if (ref === null && !DEV_CHAIN_IDS.includes(chainId)) {
    throw new Error("no upgrade-refs/<release>/ to compare storage layouts with, commit the deployed release's build-info first");
  }
  const env = ref === null ? process.env : { ...process.env, KANON_UPGRADE_REFS_DIR: ref.dir, KANON_UPGRADE_REF: ref.name };
  execFileSync("sh", ["scripts/validate-upgrades-v2.sh"], { cwd: ROOT, stdio: "inherit", env });
  return ref;
}

const VDR_REGISTRIES = {
  orgRegistry: "KanonOrgRegistry",
  didRegistry: "KanonDidRegistry",
  schemaRegistry: "KanonSchemaRegistry",
  credDefRegistry: "KanonCredDefRegistry",
  revocationRegistry: "KanonRevocationRegistry",
} as const satisfies Record<string, UpgradeableName>;

export interface ProxyRole {
  contract: UpgradeableName;
  label: string;
}

/** What the proxy is, read from the resolver and each registered VDR's info, or null when neither lists it. */
export async function proxyRole(resolverAddress: string, proxy: string): Promise<ProxyRole | null> {
  const target = getAddress(proxy);
  const resolver = await ethers.getContractAt("KanonResolverRegistry", resolverAddress);
  const count = await resolver.vdrCount().catch(() => {
    throw new Error(`${resolverAddress} is not a Kanon resolver, vdrCount() failed`);
  });
  if (getAddress(resolverAddress) === target) return { contract: "KanonResolverRegistry", label: "Kanon resolver" };
  for (let i = 0n; i < count; i++) {
    const name = await resolver.nameAt(i);
    const info = getAddress(await resolver.infoOf(name));
    if (info === target) return { contract: "KanonVdrInfo", label: `VDR ${name} info` };
    const regs = await (await ethers.getContractAt("KanonVdrInfo", info)).registries().catch(() => null);
    if (regs === null) continue;
    for (const field of Object.keys(VDR_REGISTRIES) as (keyof typeof VDR_REGISTRIES)[]) {
      if (getAddress(regs[field]) === target) return { contract: VDR_REGISTRIES[field], label: `VDR ${name} ${field}` };
    }
  }
  return null;
}

/** A revocation list without dates can't become one with dates in place, and the new code would not see the old list. */
async function requireDatedList(proxy: string): Promise<void> {
  const registry = await ethers.getContractAt("KanonRevocationRegistry", proxy);
  const dated = await registry.LIVE().then(
    () => true,
    () => false,
  );
  if (!dated) throw new Error(`${proxy} keeps a revocation list without dates and can't be upgraded, deploy a new VDR stack`);
}

export async function buildUpgradeProposal(r: UpgradeRequest): Promise<UpgradeProposal> {
  const fqn = UPGRADEABLE[r.contract];
  if (fqn === undefined) throw new Error(`unknown contract ${String(r.contract)}, expected one of ${Object.keys(UPGRADEABLE).join(", ")}`);
  for (const a of [r.proxy, r.implementation, r.resolver]) if (!isAddress(a)) throw new Error(`not an address: ${a}`);
  if (!/^[0-9a-f]{40}$/.test(r.commit)) throw new Error(`commit must be a full lowercase sha, got ${r.commit}`);
  const implementation = getAddress(r.implementation);
  if (!(await runsBuild(implementation, fqn))) throw new Error(`${implementation} is not this checkout's ${fqn} build`);
  const proxy = getAddress(r.proxy);
  const role = await proxyRole(r.resolver, proxy);
  if (role === null) throw new Error(`${proxy} is not the resolver ${r.resolver} or the info or a registry of a VDR registered in it`);
  if (role.contract !== r.contract) throw new Error(`${proxy} is the ${role.label}, a ${role.contract}, not a ${r.contract}`);
  if (r.contract === "KanonRevocationRegistry") await requireDatedList(proxy);
  const current = await implementationOf(proxy);
  if (current === null) throw new Error(`${proxy} has no ERC-1967 implementation`);
  const ref = r.ref ?? null;
  if (ref === null) {
    const chainId = (await ethers.provider.getNetwork()).chainId;
    if (!DEV_CHAIN_IDS.includes(chainId)) throw new Error(`chain ${chainId} needs the upgrade-refs release the layout check used`);
  } else if (!(await runsBuild(current, fqn, join(ref.dir, ref.name)))) {
    throw new Error(
      `${proxy} runs ${current}, which is not the ${fqn} build in upgrade-refs/${ref.name}. ` +
        "Commit that release's build-info or set KANON_UPGRADE_REF to the deployed release",
    );
  }
  const buildInfo = await hre.artifacts.getBuildInfo(fqn);
  if (buildInfo === undefined) throw new Error(`no build info for ${fqn}, run npx hardhat compile`);
  const iface = (await ethers.getContractFactory(r.contract)).interface;
  const checked = ref === null ? "" : `, layout checked against upgrade-refs/${ref.name}`;
  return {
    targets: [proxy],
    values: [0n],
    calldatas: [iface.encodeFunctionData("upgradeToAndCall", [implementation, "0x"])],
    description:
      `Upgrade ${r.contract} (${role.label}) ${proxy} from ${current} to ${implementation} ` +
      `(commit ${r.commit}, build-info ${buildInfo.id}${checked})`,
  };
}

async function main(): Promise<void> {
  const contract = process.env.KANON_UPGRADE_CONTRACT as UpgradeableName | undefined;
  const proxy = process.env.KANON_UPGRADE_PROXY ?? "";
  const implementation = process.env.KANON_UPGRADE_IMPLEMENTATION ?? "";
  const commit = process.env.KANON_UPGRADE_COMMIT ?? "";
  const resolver = process.env.KANON_UPGRADE_RESOLVER ?? "";
  if (contract === undefined || !proxy || !implementation || !commit || !resolver) {
    throw new Error(
      "set KANON_UPGRADE_CONTRACT, KANON_UPGRADE_PROXY, KANON_UPGRADE_IMPLEMENTATION, KANON_UPGRADE_COMMIT and KANON_UPGRADE_RESOLVER",
    );
  }
  const sha = requireCleanCheckoutAt(commit);
  await hre.run("compile", { quiet: true });
  const ref = requireLayoutCheck((await ethers.provider.getNetwork()).chainId);
  const proposal = await buildUpgradeProposal({ contract, proxy, implementation, commit: sha, resolver, ref });
  console.log(JSON.stringify({ ...proposal, values: proposal.values.map(String) }, null, 2));

  if (process.env.KANON_PROPOSE !== "1") return;
  const governorAddress = process.env.KANON_GOVERNOR;
  if (governorAddress === undefined) throw new Error("KANON_PROPOSE=1 needs KANON_GOVERNOR, the Kanon root Governor");
  const [signer] = await ethers.getSigners();
  const description = withProposer(proposal.description, await signer.getAddress());
  const governor = await ethers.getContractAt("KanonGovernor", governorAddress, signer);
  const tx = await governor.propose(proposal.targets, proposal.values, proposal.calldatas, description);
  await tx.wait();
  const id = await governor.hashProposal(proposal.targets, proposal.values, proposal.calldatas, ethers.id(description));
  console.log(`proposed ${id} in tx ${tx.hash}`);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
