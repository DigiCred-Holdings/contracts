import hre, { ethers, network } from "hardhat";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join, relative } from "path";
import { Manifest } from "@openzeppelin/upgrades-core";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import {
  AbiCoder,
  BaseContract,
  Overrides,
  TransactionReceipt,
  TransactionResponse,
  ZeroAddress,
  decodeBytes32String,
  encodeBytes32String,
  getAddress,
  getCreateAddress,
  id,
  keccak256,
} from "ethers";
import { IKanonDidRegistry } from "../../typechain-types";
import { Proposal, deployKanon, deployVdr, governanceDidProposal, registerVdrProposal } from "./deploy";
import {
  DEPLOY_ALLOWLIST_ADDRESS,
  DEV_CHAIN_IDS,
  DeployAllowlistHandover,
  DeployJournal,
  ERC1967_PROXY,
  GovernanceDeployment,
  MIN_FOR_VOTES,
  chainKind,
  requireDeployableChain,
  requireVerifierAllowed,
  runsV1Allowlist,
  withProposer,
} from "./lib";
import { GovernanceConfig, LoadedConfig, NetworkConfig, VdrConfig, loadNetworkConfig, memberProblems, votingProblems } from "./network-config";
import { vetPauserSafe } from "./pauser-safe";
import { buildAllowlistProposal } from "./propose-deployers";
import { vetAllowlist } from "./verify-allowlist";
import { KanonReport, vetKanon } from "./verify-kanon";
import { implementationOf, membersOf, runsBuild, runsLibraryBuild, stockProxyRuntime, vetVdr } from "./verify-vdr";
import { DEV_VKEY_HASH, VerifierBuild, trackedCircuit, verifierBuild, verifierKeyMismatches } from "./verifier-key";

const ROOT = join(__dirname, "..", "..");
const SECP256K1 = 1;
const DID_STATUS = ["NONE", "PENDING", "APPROVED", "SUSPENDED", "REVOKED", "ARCHIVED"] as const;
// what the deployment file records the build-info id of, so a member can rebuild exactly these
const BUILT = [
  "KanonNrVerifierV2",
  "PoseidonT4",
  "KanonMembership",
  "KanonTimelockV2",
  "KanonGovernor",
  "KanonResolverRegistry",
  "KanonOrgRegistry",
  "KanonDidRegistry",
  "KanonSchemaRegistry",
  "KanonCredDefRegistry",
  "KanonRevocationRegistry",
  "KanonVdrInfo",
] as const;

export interface ContractRecord {
  address: string;
  nonce: number;
  /** latest block when the tx was planned, where a rerun starts looking for it */
  plannedBlock: number;
  txHash?: string;
  blockNumber?: number;
}

export interface GovernanceAddresses {
  membership: string;
  timelock: string;
  governor: string;
}

export interface VdrAddresses extends GovernanceAddresses {
  info: string;
  orgRegistry: string;
  didRegistry: string;
  schemaRegistry: string;
  credDefRegistry: string;
  revocationRegistry: string;
}

export interface ImplementationRecord {
  address: string;
  /** from the OpenZeppelin manifest, null when it does not list the implementation */
  txHash: string | null;
}

export interface SourceStatus {
  commit: string;
  /** tracked files that differ from the commit */
  changed: string[];
}

/** The top-level fields are the ones deploy-local.ts writes, so a client reads either file. */
export interface DeploymentFile {
  network: string;
  chainId: string;
  genesisHash: string;
  configHash: string;
  deployKey: string;
  pauser: string;
  status: "deploying" | "deployed";
  startedAt: string;
  /** latest block when the deploy started, where verify starts reading logs (KANON_VET_FROM_BLOCK) */
  firstBlock: number;
  firstBlockHash: string;
  source: SourceStatus;
  /** build-info id by fully qualified contract name */
  buildInfo: Record<string, string>;
  finishedAt?: string;
  resolverRegistry?: string;
  poseidonT4?: string;
  nrVerifier?: string;
  deployAllowlist: string | null;
  deployAllowlistHandover?: DeployAllowlistHandover;
  /** who owned 0x...8888 at the deploy, and hands it over while the handover is pending */
  deployAllowlistOwner?: string;
  kanon?: GovernanceAddresses;
  vdrs: Record<string, VdrAddresses>;
  contracts: Record<string, ContractRecord>;
  /** the implementation behind each proxy in `contracts`, by the same key */
  implementations?: Record<string, ImplementationRecord>;
}

export interface Target {
  configFile: string;
  loaded: LoadedConfig;
  deploymentPath: string;
  /** the checkout's git state, read with git when not given */
  source?: SourceStatus;
}

export interface Row {
  check: string;
  status: "pass" | "fail" | "pending";
  detail: string;
  problems: string[];
}

export type RecordStage = "planned" | "sent" | "confirmed" | "adopted" | "dropped";

export interface RunOptions {
  log?: (line: string) => void;
  onRecord?: (key: string, stage: RecordStage) => void;
}

export function defaultDeploymentPath(networkName: string): string {
  return join(ROOT, "deployments", "v2", `${networkName}.json`);
}

export function readDeployment(path: string): DeploymentFile {
  return JSON.parse(readFileSync(path, "utf8")) as DeploymentFile;
}

export function gitSource(): SourceStatus {
  const git = (args: string[]): string => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" });
  return {
    commit: git(["rev-parse", "HEAD"]).trim(),
    changed: git(["status", "--porcelain", "--untracked-files=no"])
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => l.slice(3)),
  };
}

class CheckFailed extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("; "));
  }
}

async function row(check: string, run: () => Promise<string>): Promise<Row> {
  try {
    return { check, status: "pass", detail: await run(), problems: [] };
  } catch (err) {
    if (err instanceof CheckFailed) return { check, status: "fail", detail: `${err.problems.length} problem(s)`, problems: err.problems };
    return { check, status: "fail", detail: (err as Error).message, problems: [] };
  }
}

export function printRows(log: (line: string) => void, title: string, rows: Row[]): void {
  const width = Math.max(...rows.map((r) => r.check.length));
  log(`${title}:`);
  for (const r of rows) {
    log(`  ${r.check.padEnd(width)}  ${r.status.toUpperCase().padEnd(7)}  ${r.detail}`);
    for (const p of r.problems) log(`  ${" ".repeat(width + 11)}- ${p}`);
  }
}

async function runsExpected(address: string, contract: string): Promise<boolean> {
  if (contract === ERC1967_PROXY) return (await ethers.provider.getCode(address)).toLowerCase() === stockProxyRuntime();
  const artifact = await hre.artifacts.readArtifact(contract);
  const fqn = `${artifact.sourceName}:${artifact.contractName}`;
  // solc leaves a library's PUSH20 self-address call guard as zeros in the build
  return artifact.deployedBytecode.startsWith(`0x73${"00".repeat(20)}`) ? runsLibraryBuild(address, fqn) : runsBuild(address, fqn);
}

/** Why a record can not be built on, or null. A resume trusts no record the chain does not back. */
async function recordProblem(key: string, contract: string, rec: ContractRecord, deployKey: string): Promise<string | null> {
  if (rec.txHash === undefined || rec.blockNumber === undefined) return `${key}: its tx is not recorded as mined`;
  if (getCreateAddress({ from: deployKey, nonce: rec.nonce }) !== getAddress(rec.address)) {
    return `${key}: ${rec.address} is not what nonce ${rec.nonce} of the deploy key creates`;
  }
  const receipt = await ethers.provider.getTransactionReceipt(rec.txHash);
  if (receipt === null) return `${key}: the node does not know its tx ${rec.txHash}`;
  const created = receipt.contractAddress === null ? null : getAddress(receipt.contractAddress);
  if (receipt.status !== 1 || getAddress(receipt.from) !== getAddress(deployKey) || created !== getAddress(rec.address) || receipt.blockNumber !== rec.blockNumber) {
    return `${key}: tx ${rec.txHash} is not a create of ${rec.address} by the deploy key in block ${rec.blockNumber}`;
  }
  if (!(await runsExpected(rec.address, contract))) return `${key}: ${rec.address} is not the ${contract} build`;
  return null;
}

/**
 * Writes the plan of each deploy (nonce and address) before it sends the tx, the tx hash right after, and the block
 * once it is mined. So a rerun finds every tx an interrupted run sent, and sends again only what never got mined.
 */
export class FileJournal implements DeployJournal {
  constructor(
    private readonly path: string,
    readonly file: DeploymentFile,
    private readonly signer: HardhatEthersSigner,
    private readonly onRecord: (key: string, stage: RecordStage, rec: ContractRecord) => void,
  ) {}

  save(): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.file, null, 2) + "\n");
    renameSync(`${this.path}.tmp`, this.path);
  }

  recorded(key: string): ContractRecord | undefined {
    return this.file.contracts[key];
  }

  async settled(key: string, contract: string): Promise<string | undefined> {
    const rec = this.file.contracts[key];
    if (rec === undefined) return undefined;
    if (rec.blockNumber !== undefined) {
      const problem = await recordProblem(key, contract, rec, this.signer.address);
      if (problem !== null) throw new Error(`${problem}. The deployment file does not match the chain, find out why before you go on`);
      return getAddress(rec.address);
    }
    if (await this.settle(key, contract, rec)) return getAddress(rec.address);
    delete this.file.contracts[key];
    this.save();
    this.onRecord(key, "dropped", rec);
    return undefined;
  }

  async deploy(key: string, contract: string, send: (overrides: Overrides) => Promise<BaseContract>, at?: string): Promise<string> {
    const done = await this.settled(key, contract);
    if (done === undefined) return this.send(key, send, at);
    if (at !== undefined && getAddress(at) !== done) throw new Error(`${key} is at ${done}, but has to be at ${at}`);
    return done;
  }

  private record(key: string, stage: RecordStage, rec: ContractRecord): void {
    this.file.contracts[key] = rec;
    this.save();
    this.onRecord(key, stage, rec);
  }

  private async nonces(): Promise<{ latest: number; pending: number }> {
    return { latest: await this.signer.getNonce("latest"), pending: await this.signer.getNonce("pending") };
  }

  private inPool(): Error {
    return new Error(`the deploy key ${this.signer.address} has a transaction in the pool, wait until it is mined and run again`);
  }

  private async send(key: string, send: (overrides: Overrides) => Promise<BaseContract>, at?: string): Promise<string> {
    const { latest: nonce, pending } = await this.nonces();
    if (pending !== nonce) throw this.inPool();
    const address = getCreateAddress({ from: this.signer.address, nonce });
    if (at !== undefined && getAddress(at) !== address) {
      throw new Error(`${key} has to go to ${at}, but nonce ${nonce} of the deploy key creates ${address}, so another tx used the deploy key`);
    }
    const planned: ContractRecord = { address, nonce, plannedBlock: await ethers.provider.getBlockNumber() };
    this.record(key, "planned", planned);
    const contract = await send({ nonce });
    const tx = contract.deploymentTransaction();
    if (tx === null || getAddress(await contract.getAddress()) !== address) throw new Error(`${key} did not go to the planned ${address}`);
    this.record(key, "sent", { ...planned, txHash: tx.hash });
    const receipt = await tx.wait();
    if (receipt === null) throw new Error(`${key}: no receipt for ${tx.hash}`);
    this.record(key, "confirmed", { ...planned, txHash: tx.hash, blockNumber: receipt.blockNumber });
    return address;
  }

  /** Finishes what an earlier run started for `key`. False when its tx never got into a block, so `key` goes out again. */
  private async settle(key: string, contract: string, rec: ContractRecord): Promise<boolean> {
    let txHash = rec.txHash;
    if (txHash === undefined) {
      const { latest, pending } = await this.nonces();
      if (latest <= rec.nonce) {
        if (pending > latest) throw this.inPool();
        return false;
      }
      // the earlier run stopped between sending the tx and writing its hash
      txHash = (await this.findSent(rec))?.hash;
      if (txHash === undefined) throw new Error(`${key}: nonce ${rec.nonce} of the deploy key is used, but no tx with it is in blocks ${rec.plannedBlock} and later`);
    }
    const receipt = await this.receipt(txHash);
    if (receipt === null) {
      if ((await this.nonces()).latest <= rec.nonce) return false;
      throw new Error(`${key}: the node no longer knows deploy tx ${txHash}, but nonce ${rec.nonce} of the deploy key is used`);
    }
    if (receipt.status !== 1) throw new Error(`${key}: deploy tx ${txHash} reverted`);
    const done = { ...rec, txHash, blockNumber: receipt.blockNumber };
    const problem = await recordProblem(key, contract, done, this.signer.address);
    if (problem !== null) throw new Error(`${problem}. Look at that tx before you go on`);
    this.record(key, rec.txHash === undefined ? "adopted" : "confirmed", done);
    return true;
  }

  /** Waits while the tx is in the pool. Null when the node does not know it. */
  private async receipt(hash: string): Promise<TransactionReceipt | null> {
    const receipt = await ethers.provider.getTransactionReceipt(hash);
    if (receipt !== null) return receipt;
    const tx = await ethers.provider.getTransaction(hash);
    return tx === null ? null : tx.wait();
  }

  private async findSent(rec: ContractRecord): Promise<TransactionResponse | undefined> {
    const latest = await ethers.provider.getBlockNumber();
    for (let n = rec.plannedBlock; n <= latest; n++) {
      const block = await ethers.provider.getBlock(n, true);
      const tx = block?.prefetchedTransactions.find((t) => getAddress(t.from) === this.signer.address && t.nonce === rec.nonce);
      if (tx !== undefined) return tx;
    }
    return undefined;
  }
}

/** Refuses a second deploy on the same file while the first runs. `hardhat run` forks a child, which outlives a killed parent. */
function takeLock(deploymentPath: string): () => void {
  const path = `${deploymentPath}.lock`;
  mkdirSync(dirname(path), { recursive: true });
  for (;;) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx" });
      return () => {
        if (existsSync(path)) unlinkSync(path);
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    const pid = Number(readFileSync(path, "utf8"));
    if (alive(pid)) throw new Error(`process ${pid} is deploying with ${deploymentPath} (${path}). Wait for it to end, or stop it, then run again`);
    unlinkSync(path);
  }
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function buildInfoIds(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of BUILT) {
    const artifact = await hre.artifacts.readArtifact(name);
    const fqn = `${artifact.sourceName}:${artifact.contractName}`;
    const info = await hre.artifacts.getBuildInfo(fqn);
    if (info === undefined) throw new Error(`no build info for ${fqn}, run npx hardhat compile`);
    out[fqn] = info.id;
  }
  return out;
}

type AllowlistKind = "none" | "v1" | "v2";

async function allowlistKind(): Promise<AllowlistKind> {
  if ((await ethers.provider.getCode(DEPLOY_ALLOWLIST_ADDRESS)) === "0x") return "none";
  return (await runsV1Allowlist()) ? "v1" : "v2";
}

function configReady(t: Target): boolean {
  return t.loaded.problems.length === 0 && t.loaded.placeholders.length === 0;
}

function shortList(xs: string[], max = 5): string {
  return xs.length <= max ? xs.join(", ") : `${xs.slice(0, max).join(", ")} and ${xs.length - max} more`;
}

/** Only the config rows until the config is ready, since every other row reads its values. */
export async function preflight(t: Target, mode: "plan" | "deploy"): Promise<Row[]> {
  const c = t.loaded.config;
  const configRows = [
    await row("config", async () => {
      if (t.loaded.problems.length > 0) throw new CheckFailed(t.loaded.problems);
      return `${t.configFile}, hash ${t.loaded.hash}`;
    }),
    await row("placeholders", async () => {
      if (t.loaded.placeholders.length > 0) throw new CheckFailed(t.loaded.placeholders);
      return "none left";
    }),
  ];
  if (!configReady(t)) return configRows;
  const existing = existsSync(t.deploymentPath) ? readDeployment(t.deploymentPath) : undefined;
  const chainId = (await ethers.provider.getNetwork()).chainId;
  const genesis = (await ethers.provider.getBlock(0))?.hash ?? "";
  const governances = [["kanon", c.kanon] as const, ...c.vdrs.map((v) => [v.name, v] as const)];
  const kind = await allowlistKind();
  const allowlist = await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS);
  const mayDeploy = kind === "none" || (await allowlist.canDeploy(c.deployKey).catch(() => false));
  let source: SourceStatus | undefined;
  return [
    ...configRows,
    await row("network", async () => {
      if (network.name !== c.network) throw new Error(`--network ${network.name}, but the config is for ${c.network}`);
      return network.name;
    }),
    await row("chain id", async () => {
      if (chainId !== BigInt(c.chainId)) throw new Error(`the node is on chain ${chainId}, the config says ${c.chainId}`);
      return String(chainId);
    }),
    await row("genesis hash", async () => {
      if (genesis !== c.genesisHash) throw new Error(`block 0 is ${genesis}, the config pins ${c.genesisHash}`);
      return genesis;
    }),
    await row("dev or production", async () => {
      if (!c.production && !DEV_CHAIN_IDS.includes(chainId)) throw new Error(`chain ${chainId} is not in DEV_CHAIN_IDS, set production to true`);
      return c.production ? "production" : "dev";
    }),
    await row("source", async () => {
      source = t.source ?? gitSource();
      if (source.changed.length === 0) return `commit ${source.commit}, nothing uncommitted`;
      const files = shortList(source.changed);
      if (c.production) {
        throw new Error(
          `${source.changed.length} tracked file(s) differ from commit ${source.commit}: ${files}. ` +
            "Production deploys only a clean, pushed and tagged commit (docs/v2/DEPLOY.md section 2)",
        );
      }
      return `commit ${source.commit} and ${source.changed.length} uncommitted change(s), allowed on a dev network: ${files}`;
    }),
    await row("deploy key", async () => {
      const signers = await ethers.getSigners();
      if (signers.length === 0) {
        if (mode === "deploy") throw new Error(`network ${network.name} has no key, put the deploy key in its keys variable`);
        return `no key loaded, plan reads as ${c.deployKey}`;
      }
      if (signers[0].address !== c.deployKey) throw new Error(`the first key is ${signers[0].address}, the config's deployKey is ${c.deployKey}`);
      return `${c.deployKey} is the first key`;
    }),
    // the plugin refuses the probe, a create from the deploy key, until the key is on the allowlist
    mayDeploy
      ? await row("Cancun", async () => {
          await requireDeployableChain(ethers.provider, c.deployKey);
          return "PUSH0, TSTORE, TLOAD and MCOPY run in a create from the deploy key";
        })
      : { check: "Cancun", status: "pending", detail: "probed once the deploy key may deploy, see deploy permission", problems: [] },
    await row("deploy permission", async () => {
      if (kind === "none") {
        try {
          await ethers.provider.call({ from: ZeroAddress, data: "0x00" });
        } catch (err) {
          throw new Error(`${DEPLOY_ALLOWLIST_ADDRESS} has no code, yet a create from the zero address fails, so something else gates deploys: ${(err as Error).message}`);
        }
        return `no allowlist at ${DEPLOY_ALLOWLIST_ADDRESS} and no plugin gates deploys`;
      }
      const owner = getAddress(await allowlist.owner());
      if (!(await allowlist.canDeploy(c.deployKey))) {
        throw new Error(`${c.deployKey} is not on the allowlist, its owner ${owner} has to addDeployer(${c.deployKey}) first`);
      }
      if (kind === "v1") return `the v1 AccountPermissions lists the deploy key, its owner ${owner} hands it to the Kanon timelock after the deploy`;
      if (owner !== c.deployKey && owner !== existing?.contracts["kanon.timelock"]?.address) {
        throw new Error(`KanonDeployAllowlist is owned by ${owner}, but deployKanon hands it to the Kanon timelock, so the deploy key has to own it`);
      }
      return "KanonDeployAllowlist lists the deploy key, deployKanon hands it to the Kanon timelock";
    }),
    await row("deploy key nonce", async () => {
      const latest = await ethers.provider.getTransactionCount(c.deployKey, "latest");
      const pending = await ethers.provider.getTransactionCount(c.deployKey, "pending");
      if (pending !== latest) throw new Error(`${pending - latest} tx of the deploy key are still in the pool, wait until they are mined`);
      return `next nonce ${latest}`;
    }),
    await row("members", async () => {
      const problems = memberProblems(c);
      if (problems.length > 0) throw new CheckFailed(problems);
      return governances.map(([name, g]) => `${name} ${g.members.length}`).join(", ");
    }),
    await row("pauser", async () => {
      const report = await vetPauserSafe(c.pauser, { owners: c.pauserOwners, threshold: c.pauserThreshold });
      if (report.problems.length > 0) throw new CheckFailed(report.problems);
      return `Safe 1.4.1 ${c.pauser}, ${report.threshold} of ${report.owners.length} as configured, no module or guard`;
    }),
    await row("voting settings", async () => {
      const problems = votingProblems(c);
      if (problems.length > 0) throw new CheckFailed(problems);
      return governances
        .map(([name, g]) => `${name} delay ${g.votingDelay}, period ${g.votingPeriod}, quorum ${g.quorumPercent}%, timelock ${g.timelockDelay} s`)
        .join("; ");
    }),
    await row("verifier", async () => {
      const build = await verifierBuild();
      const tracked = trackedCircuit();
      const problems = verifierKeyMismatches(build, tracked);
      if (build.vkeyHash !== c.verifierVkeyHash) {
        problems.push(`the KanonNrVerifierV2 build has VKEY_HASH ${build.vkeyHash}, the config's verifierVkeyHash is ${c.verifierVkeyHash}`);
      }
      if (c.production && build.isDev) {
        problems.push("a production network needs the trusted setup verifier (IS_DEV false, docs/v2/REVOCATION.md section 4), this build has the dev one");
      }
      if (c.production && [build.vkeyHash, c.verifierVkeyHash].includes(DEV_VKEY_HASH)) {
        problems.push(`${DEV_VKEY_HASH} is the dev setup that one machine ran, never on a production network`);
      }
      if (build.isDev && !c.devVerifier && !c.production) problems.push("this build has the dev verifier, set devVerifier to true to deploy it on a dev network");
      try {
        requireVerifierAllowed(build.isDev, chainId);
      } catch (err) {
        problems.push((err as Error).message);
      }
      if (problems.length > 0) throw new CheckFailed(problems);
      return `KanonNrVerifierV2 with IS_DEV ${build.isDev} and VKEY_HASH ${build.vkeyHash}, the keccak256 of ${relative(ROOT, tracked.vkeyFile)} and the config's`;
    }),
    await row("deployment file", async () => {
      if (existing === undefined) return `${t.deploymentPath} is new`;
      if (existing.status === "deployed") {
        throw new Error(`${t.deploymentPath} holds a deploy that finished ${existing.finishedAt}. Run MODE=verify, or move the file away to deploy again`);
      }
      if (existing.configHash !== t.loaded.hash) {
        throw new Error(`${t.deploymentPath} holds a deploy of another config (hash ${existing.configHash}), resume it with that config or move the file away`);
      }
      if (existing.chainId !== String(chainId) || existing.genesisHash !== genesis || getAddress(existing.deployKey) !== c.deployKey) {
        throw new Error(`${t.deploymentPath} is from another chain or deploy key`);
      }
      const problems: string[] = [];
      const firstBlockHash = (await ethers.provider.getBlock(existing.firstBlock))?.hash;
      if (firstBlockHash !== existing.firstBlockHash) {
        problems.push(`block ${existing.firstBlock} is ${firstBlockHash} on this chain, the file says ${existing.firstBlockHash}`);
      }
      const now = source ?? t.source ?? gitSource();
      if (existing.source?.commit !== now.commit) problems.push(`the deploy started from commit ${existing.source?.commit}, this checkout is at ${now.commit}`);
      const ids = await buildInfoIds();
      const rebuilt = Object.keys(ids).filter((fqn) => existing.buildInfo?.[fqn] !== ids[fqn]);
      if (rebuilt.length > 0) problems.push(`the build changed since the deploy started: ${shortList(rebuilt)}`);
      const steps = planSteps(c, await verifierBuild());
      const unknown = Object.keys(existing.contracts).filter((key) => !steps.some((s) => s.key === key));
      if (unknown.length > 0) problems.push(`it records ${unknown.join(", ")}, which this config does not deploy`);
      let done = 0;
      for (const s of steps) {
        const rec = existing.contracts[s.key];
        if (rec?.blockNumber === undefined) continue;
        done++;
        const problem = await recordProblem(s.key, s.artifact, rec, c.deployKey);
        if (problem !== null) problems.push(problem);
      }
      if (problems.length > 0) throw new CheckFailed(problems);
      return `holds a stopped deploy with ${done} contracts done, each checked on chain, deploy resumes it`;
    }),
    await row("OpenZeppelin manifest", async () => {
      if ((await chainKind()) === "dev") return "hardhat and anvil keep their own";
      const manifest = await Manifest.forNetwork(hre.network.provider);
      if (!existsSync(manifest.file)) return `no ${manifest.file} yet`;
      const stale: string[] = [];
      for (const impl of Object.values((await manifest.read()).impls)) {
        if (impl?.txHash !== undefined && (await ethers.provider.getTransaction(impl.txHash)) === null) stale.push(impl.address);
      }
      if (stale.length > 0) {
        throw new Error(`${manifest.file} lists implementations whose deploy tx is not on this chain (${stale.join(", ")}), another chain with id ${chainId} wrote it. Move it away`);
      }
      return `${manifest.file} has nothing from another chain`;
    }),
  ];
}

export interface PlannedStep {
  key: string;
  /** the artifact the deploy checks the created code against, or ERC1967_PROXY */
  artifact: string;
  contract: string;
  args: string;
}

function governanceSteps(prefix: string, name: string, symbol: string, g: GovernanceConfig): PlannedStep[] {
  return [
    {
      key: `${prefix}.membership`,
      artifact: "KanonMembership",
      contract: "KanonMembership",
      args: `("${name} Membership", "${symbol}", owner <${prefix}.timelock>, members ${g.members.join(", ")})`,
    },
    {
      key: `${prefix}.timelock`,
      artifact: "KanonTimelockV2",
      contract: "KanonTimelockV2",
      args: `(minDelay ${g.timelockDelay} s, proposers [<${prefix}.governor>], executors anyone, no admin)`,
    },
    {
      key: `${prefix}.governor`,
      artifact: "KanonGovernor",
      contract: "KanonGovernor",
      args:
        `("${name} Governor", <${prefix}.membership>, <${prefix}.timelock>, votingDelay ${g.votingDelay} blocks, ` +
        `votingPeriod ${g.votingPeriod} blocks, quorum ${g.quorumPercent} percent)`,
    },
  ];
}

/** Has to list the keys deployKanon and deployVdr record, in their order. DeployNetwork.test.ts checks it. */
export function planSteps(c: NetworkConfig, verifier: Pick<VerifierBuild, "isDev" | "vkeyHash">): PlannedStep[] {
  const proxy = (key: string, contract: string, args: string): PlannedStep => ({ key, artifact: ERC1967_PROXY, contract: `${contract} proxy`, args });
  const steps: PlannedStep[] = [
    { key: "nrVerifier", artifact: "KanonNrVerifierV2", contract: "KanonNrVerifierV2", args: `(IS_DEV ${verifier.isDev}, VKEY_HASH ${verifier.vkeyHash})` },
    { key: "kanon.poseidonT4", artifact: "PoseidonT4", contract: "PoseidonT4", args: "(the KNR-2 hasher every VDR uses)" },
    ...governanceSteps("kanon", "Kanon", "KANON", c.kanon),
    proxy("kanon.resolver", "KanonResolverRegistry", `initialize(admin, registrar and upgrader <kanon.timelock>, pauser ${c.pauser})`),
  ];
  for (const v of c.vdrs) {
    const k = `vdr.${v.name}`;
    const roles = `roles {admin, upgrader and config <kanon.timelock>, governance <${k}.timelock>, pauser ${c.pauser}}`;
    steps.push(
      ...governanceSteps(k, `Kanon ${v.name}`, `KANON-${v.name.toUpperCase()}`, v),
      proxy(`${k}.orgRegistry`, "KanonOrgRegistry", `initialize(${roles}, ${v.governanceOrgId}, "${v.governanceOrgName}")`),
      proxy(`${k}.didRegistry`, "KanonDidRegistry", `initialize(roles, <${k}.orgRegistry>)`),
      proxy(`${k}.schemaRegistry`, "KanonSchemaRegistry", `initialize(roles, <${k}.orgRegistry>)`),
      proxy(`${k}.credDefRegistry`, "KanonCredDefRegistry", `initialize(roles, <${k}.orgRegistry>, <${k}.schemaRegistry>, <${k}.didRegistry>)`),
      proxy(
        `${k}.revocationRegistry`,
        "KanonRevocationRegistry",
        `initialize(roles, <${k}.orgRegistry>, <${k}.didRegistry>, <${k}.credDefRegistry>, <kanon.poseidonT4>, <nrVerifier>, graceSeconds ${v.graceSeconds})`,
      ),
      proxy(
        `${k}.info`,
        "KanonVdrInfo",
        `initialize(roles, "${v.name}", the 5 registries, <${k}.governor>, <${k}.timelock>, <${k}.membership>, "${v.endpoint}")`,
      ),
    );
  }
  return steps;
}

function plannedFollowUps(c: NetworkConfig, kind: AllowlistKind): string[] {
  const lines = ["After the deploy, members run these proposals. MODE=deploy and MODE=verify print them as commands, each once it is due:"];
  if (kind === "v1") {
    lines.push(
      "  Kanon practice proposal: getMinDelay() on <kanon.timelock>, so the members show they can pass a proposal before the handover",
      `  the v1 owner hands ${DEPLOY_ALLOWLIST_ADDRESS} to <kanon.timelock> with transferOwnership (docs/v2/OPERATIONS.md section 8, steps 3 and 4)`,
    );
  }
  for (const v of c.vdrs) {
    lines.push(`  Kanon proposal: registerVdr("${v.name}", <vdr.${v.name}.info>, "${v.metadataURI}") on <kanon.resolver>`);
    lines.push(`  ${v.name} VDR proposal, after registerVdr: registerDid(${v.governanceOrgId}, ${v.governanceDidKeys.length} key(s) in no relationship) and setDidStatus APPROVED`);
  }
  if (kind !== "none") lines.push(`  Kanon proposal: removeDeployer for ${[c.deployKey, ...c.removeAfterDeploy].join(", ")} (docs/v2/OPERATIONS.md section 8, step 6)`);
  return lines;
}

export async function plan(t: Target, log: (line: string) => void = console.log): Promise<boolean> {
  const rows = await preflight(t, "plan");
  printRows(log, "preflight", rows);
  if (!configReady(t)) {
    log("");
    log("plan: fix the config first, the other checks and the deploy plan read its values");
    return false;
  }
  const c = t.loaded.config;
  const existing = existsSync(t.deploymentPath) ? readDeployment(t.deploymentPath) : undefined;
  const steps = planSteps(c, await verifierBuild());
  const width = Math.max(...steps.map((s) => s.key.length));
  log("");
  log(`deploy plan for ${c.network}, from ${c.deployKey}, the deploy writes it to ${t.deploymentPath}:`);
  for (const [i, s] of steps.entries()) {
    const rec = existing?.contracts[s.key];
    const done = rec === undefined ? "" : rec.blockNumber !== undefined ? `  [done at ${rec.address}]` : `  [started at ${rec.address}]`;
    log(`  ${String(i + 1).padStart(2)}  ${s.key.padEnd(width)}  ${s.contract} ${s.args}${done}`);
  }
  const kind = await allowlistKind();
  log(
    kind === "v1"
      ? `  the v1 AccountPermissions at ${DEPLOY_ALLOWLIST_ADDRESS} stays as it is, deployAllowlistHandover pending`
      : kind === "v2"
        ? `  then KanonDeployAllowlist at ${DEPLOY_ALLOWLIST_ADDRESS}: transferOwnership(<kanon.timelock>) by the deploy key`
        : `  no allowlist at ${DEPLOY_ALLOWLIST_ADDRESS}, deployAllowlistHandover none`,
  );
  log(`  each proxy also deploys its implementation first, unless the OpenZeppelin manifest has it`);
  log("");
  for (const line of plannedFollowUps(c, kind)) log(line);
  const ok = rows.every((r) => r.status !== "fail");
  log("");
  log(ok ? "plan: every check passed" : "plan: fix every FAIL row first, deploy refuses until then");
  return ok;
}

/** The OpenZeppelin manifest is gitignored, so the deployment file keeps the implementations too. */
async function implementations(f: DeploymentFile): Promise<Record<string, ImplementationRecord>> {
  const manifest = await Manifest.forNetwork(hre.network.provider);
  const known = Object.values((await manifest.read()).impls);
  const out: Record<string, ImplementationRecord> = {};
  for (const [key, rec] of Object.entries(f.contracts)) {
    const address = await implementationOf(rec.address);
    if (address === null) continue;
    const txHash = known.find((impl) => impl !== undefined && getAddress(impl.address) === address)?.txHash ?? null;
    out[key] = { address, txHash };
  }
  return out;
}

async function governanceAddresses(g: GovernanceDeployment): Promise<GovernanceAddresses> {
  return { membership: await g.membership.getAddress(), timelock: await g.timelock.getAddress(), governor: await g.governor.getAddress() };
}

export async function deployNetwork(t: Target, opts: RunOptions = {}): Promise<DeploymentFile> {
  const release = takeLock(t.deploymentPath);
  try {
    return await deployLocked(t, opts);
  } finally {
    release();
  }
}

async function deployLocked(t: Target, opts: RunOptions): Promise<DeploymentFile> {
  const log = opts.log ?? console.log;
  const source = t.source ?? gitSource();
  const rows = await preflight({ ...t, source }, "deploy");
  printRows(log, "preflight", rows);
  if (rows.some((r) => r.status === "fail")) throw new Error("preflight failed, nothing was sent");
  const c = t.loaded.config;
  const [signer] = await ethers.getSigners();
  const firstBlock = await ethers.provider.getBlockNumber();
  const file: DeploymentFile = existsSync(t.deploymentPath)
    ? readDeployment(t.deploymentPath)
    : {
        network: c.network,
        chainId: String(c.chainId),
        genesisHash: c.genesisHash,
        configHash: t.loaded.hash,
        deployKey: c.deployKey,
        pauser: c.pauser,
        status: "deploying",
        startedAt: new Date().toISOString(),
        firstBlock,
        firstBlockHash: (await ethers.provider.getBlock(firstBlock))?.hash ?? "",
        source,
        buildInfo: await buildInfoIds(),
        deployAllowlist: null,
        vdrs: {},
        contracts: {},
      };
  const journal = new FileJournal(t.deploymentPath, file, signer, (key, stage, rec) => {
    if (stage === "sent") log(`  ${key} sent ${rec.txHash}`);
    if (stage === "confirmed" || stage === "adopted") log(`  ${key} ${stage} at ${rec.address}, block ${rec.blockNumber}`);
    if (stage === "dropped") log(`  ${key}: its planned nonce ${rec.nonce} was never mined, it goes out again`);
    opts.onRecord?.(key, stage);
  });
  journal.save();

  log(`deploying to ${c.network}:`);
  file.nrVerifier = await journal.deploy("nrVerifier", "KanonNrVerifierV2", (o) => ethers.deployContract("KanonNrVerifierV2", [], o));
  const kanon = await deployKanon({ ...c.kanon, pauser: c.pauser }, journal);
  file.poseidonT4 = await kanon.hasher.getAddress();
  file.resolverRegistry = await kanon.resolver.getAddress();
  file.kanon = await governanceAddresses(kanon);
  file.deployAllowlistHandover = kanon.deployAllowlistHandover;
  file.deployAllowlist = kanon.deployAllowlistHandover === "none" ? null : DEPLOY_ALLOWLIST_ADDRESS;
  if (kanon.deployAllowlistHandover === "pending" && file.deployAllowlistOwner === undefined) {
    file.deployAllowlistOwner = getAddress(await (await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS)).owner());
  }
  journal.save();
  for (const v of c.vdrs) {
    const vdr = await deployVdr({ ...v, kanon, pauser: c.pauser, verifier: file.nrVerifier }, journal);
    file.vdrs[v.name] = {
      info: await vdr.info.getAddress(),
      ...(await governanceAddresses(vdr)),
      orgRegistry: await vdr.registries.orgRegistry.getAddress(),
      didRegistry: await vdr.registries.didRegistry.getAddress(),
      schemaRegistry: await vdr.registries.schemaRegistry.getAddress(),
      credDefRegistry: await vdr.registries.credDefRegistry.getAddress(),
      revocationRegistry: await vdr.registries.revocationRegistry.getAddress(),
    };
    journal.save();
  }
  file.implementations = await implementations(file);
  file.status = "deployed";
  file.finishedAt = new Date().toISOString();
  journal.save();
  log(`deployed, ${Object.keys(file.contracts).length} contracts in ${t.deploymentPath}`);
  return file;
}

async function governanceMismatches(label: string, g: GovernanceAddresses, want: GovernanceConfig, fromBlock: number): Promise<string[]> {
  const governor = await ethers.getContractAt("KanonGovernor", g.governor);
  const got: Record<keyof GovernanceConfig, string> = {
    members: (await membersOf(g.membership, fromBlock)).sort().join(", "),
    votingDelay: String(await governor.votingDelay()),
    votingPeriod: String(await governor.votingPeriod()),
    quorumPercent: String(await governor["quorumNumerator()"]()),
    timelockDelay: String(await (await ethers.getContractAt("KanonTimelockV2", g.timelock)).getMinDelay()),
  };
  const expected: Record<keyof GovernanceConfig, string> = {
    members: [...want.members].sort().join(", "),
    votingDelay: String(want.votingDelay),
    votingPeriod: String(want.votingPeriod),
    quorumPercent: String(want.quorumPercent),
    timelockDelay: String(want.timelockDelay),
  };
  return (Object.keys(got) as (keyof GovernanceConfig)[])
    .filter((k) => got[k] !== expected[k])
    .map((k) => `${label} ${k} is ${got[k]}, the config says ${expected[k]}`);
}

async function vdrMismatches(f: DeploymentFile, v: VdrConfig, production: boolean): Promise<string[]> {
  const a = f.vdrs[v.name];
  const info = await ethers.getContractAt("KanonVdrInfo", a.info);
  const revocations = await ethers.getContractAt("KanonRevocationRegistry", a.revocationRegistry);
  const verifier = getAddress(await revocations.verifierOf(await revocations.activeCircuit()));
  const problems = await governanceMismatches(`vdr ${v.name}`, a, v, f.firstBlock);
  const fields: [string, string, string][] = [
    ["name", await info.vdrName(), v.name],
    ["governance endpoint", await info.governanceEndpoint(), v.endpoint],
    ["governance org id", await (await ethers.getContractAt("KanonOrgRegistry", a.orgRegistry)).governanceOrgId(), v.governanceOrgId],
    ["graceSeconds", String(await revocations.graceSeconds()), String(v.graceSeconds)],
    ["verifier", verifier, f.nrVerifier ?? ""],
  ];
  for (const [field, got, want] of fields) if (got !== want) problems.push(`vdr ${v.name} ${field} is ${got}, expected ${want}`);
  if (production && (await (await ethers.getContractAt("IKanonNrVerifier", verifier)).IS_DEV())) problems.push(`vdr ${v.name} runs a dev verifier`);
  return problems;
}

/**
 * verify-kanon and verify-vdr vet what the chain wires together, the rest of verify reads the deployment file. So every
 * address in the file must be what the chain wires, and the registered records must be what the config says.
 */
async function wiringProblems(t: Target, f: DeploymentFile, kanon: KanonReport): Promise<string[]> {
  const c = t.loaded.config;
  const problems: string[] = [];
  const same = (what: string, got: string | null, want: string | undefined): void => {
    if (got === null || want === undefined || getAddress(got) !== getAddress(want)) problems.push(`${what} is ${got} on chain, the deployment file says ${want}`);
  };
  same("the Kanon Governor (PROPOSER of the Kanon timelock)", kanon.governor, f.kanon?.governor);
  same("the Kanon membership (token() of the Kanon Governor)", kanon.membership, f.kanon?.membership);
  const resolver = await ethers.getContractAt("KanonResolverRegistry", f.resolverRegistry ?? ZeroAddress);
  for (const v of c.vdrs) {
    const a = f.vdrs[v.name];
    if (a === undefined) {
      problems.push(`vdr ${v.name} is not in the deployment file`);
      continue;
    }
    const info = await ethers.getContractAt("KanonVdrInfo", a.info);
    const regs = await info.registries();
    const governance = await info.governance();
    for (const k of ["orgRegistry", "didRegistry", "schemaRegistry", "credDefRegistry", "revocationRegistry"] as const) {
      same(`vdr ${v.name} registries().${k} of its info`, regs[k], a[k]);
    }
    for (const k of ["governor", "timelock", "membership"] as const) same(`vdr ${v.name} governance().${k} of its info`, governance[k], a[k]);
    const hasher = (await (await ethers.getContractAt("KanonRevocationRegistry", regs.revocationRegistry)).dependencies()).hasher;
    same(`vdr ${v.name} hasher of its revocation registry`, hasher, f.poseidonT4);
    const org = await (await ethers.getContractAt("KanonOrgRegistry", regs.orgRegistry)).getOrg(v.governanceOrgId);
    if (org.name !== v.governanceOrgName) problems.push(`vdr ${v.name} governance org name is ${JSON.stringify(org.name)}, the config says ${JSON.stringify(v.governanceOrgName)}`);
    if (await resolver.exists(v.name)) {
      const listed = getAddress(await resolver.infoOf(v.name));
      if (listed !== getAddress(a.info)) {
        problems.push(`the resolver lists VDR ${v.name} at ${listed}, not at this deploy's info ${a.info}, so registerVdr for it can never pass`);
        continue;
      }
      const metadataURI = (await resolver.getVdr(v.name)).metadataURI;
      if (metadataURI !== v.metadataURI) problems.push(`vdr ${v.name} metadataURI is ${JSON.stringify(metadataURI)}, the config says ${JSON.stringify(v.metadataURI)}`);
    }
    const dids = await ethers.getContractAt("KanonDidRegistry", regs.didRegistry);
    if (await dids.exists(v.governanceOrgId)) {
      const methods = (await dids.getDid(v.governanceOrgId)).doc.verificationMethods;
      const got = methods.map((m) => `${decodeBytes32String(m.id)} ${m.vmType} ${m.publicKey.toLowerCase()}`);
      const want = governanceDidDocument(v.governanceDidKeys).verificationMethods.map(
        (m) => `${decodeBytes32String(String(m.id))} ${m.vmType} ${String(m.publicKey).toLowerCase()}`,
      );
      if (got.join() !== want.join()) problems.push(`vdr ${v.name} governance org DID lists [${got.join(", ")}], governanceDidKeys give [${want.join(", ")}]`);
    }
  }
  return problems;
}

async function allowlistRow(f: DeploymentFile, c: NetworkConfig, kanonTimelock: string): Promise<Row> {
  const check = "deploy allowlist (verify-allowlist)";
  if (f.deployAllowlist === null) return { check, status: "pass", detail: "this chain has none", problems: [] };
  const report = await vetAllowlist(kanonTimelock);
  const waiting = `${DEPLOY_ALLOWLIST_ADDRESS}: owner is ${f.deployAllowlistOwner}, expected the Kanon timelock ${kanonTimelock}`;
  const problems = report.problems.filter((p) => f.deployAllowlistHandover !== "pending" || p !== waiting);
  const expected = new Set([getAddress(f.deployKey), ...c.removeAfterDeploy, ...c.keepDeployers]);
  const unexpected = report.deployers.filter((d) => !expected.has(d));
  if (unexpected.length > 0) {
    problems.push(`${DEPLOY_ALLOWLIST_ADDRESS} lists ${unexpected.join(", ")}, which is neither the deploy key nor in removeAfterDeploy or keepDeployers`);
  }
  if (problems.length > 0) return { check, status: "fail", detail: `${problems.length} problem(s)`, problems };
  if (problems.length < report.problems.length) {
    return { check, status: "pending", detail: `the v1 owner ${f.deployAllowlistOwner} still owns it, the handover steps below give it to the Kanon timelock`, problems: [] };
  }
  const deployers = report.deployers.length > 0 ? `deployers ${report.deployers.join(", ")}` : "no deployers left";
  return { check, status: "pass", detail: `owned by the Kanon timelock, ${deployers}`, problems: [] };
}

export async function verifyNetwork(t: Target): Promise<Row[]> {
  const c = t.loaded.config;
  if (!existsSync(t.deploymentPath)) return [{ check: "deployment file", status: "fail", detail: `${t.deploymentPath} does not exist`, problems: [] }];
  const f = readDeployment(t.deploymentPath);
  const rows = [
    await row("deployment file", async () => {
      if (f.status !== "deployed") throw new Error("the deploy has not finished, MODE=deploy resumes it");
      if (f.configHash !== t.loaded.hash) throw new Error(`the config changed after the deploy (hash ${t.loaded.hash}, the file has ${f.configHash})`);
      return `${t.deploymentPath}, finished ${f.finishedAt} from commit ${f.source?.commit}`;
    }),
  ];
  const kanonAddresses = f.kanon;
  const resolver = f.resolverRegistry;
  if (f.status !== "deployed" || kanonAddresses === undefined || resolver === undefined) return rows;
  const kanonTimelock = getAddress(kanonAddresses.timelock);
  rows.push(
    await row("chain", async () => {
      const chainId = (await ethers.provider.getNetwork()).chainId;
      const genesis = (await ethers.provider.getBlock(0))?.hash;
      const first = (await ethers.provider.getBlock(f.firstBlock))?.hash;
      if (String(chainId) !== f.chainId || genesis !== f.genesisHash || first !== f.firstBlockHash) {
        throw new Error(`the node is on chain ${chainId} with block 0 ${genesis} and block ${f.firstBlock} ${first}, the file is for ${f.chainId} ${f.genesisHash} ${f.firstBlockHash}`);
      }
      return `${chainId}, block 0 ${genesis}`;
    }),
  );
  const allowlistProblems = f.deployAllowlist === null ? [] : (await vetAllowlist(kanonTimelock)).problems;
  const vetted: { kanon?: KanonReport } = {};
  rows.push(
    await row("kanon root (verify-kanon)", async () => {
      const kanon = await vetKanon({ resolver, kanonTimelock, pauser: c.pauser, requireAllowlist: c.production, fromBlock: f.firstBlock });
      vetted.kanon = kanon;
      const problems = kanon.problems.filter((p) => !allowlistProblems.includes(p));
      if (problems.length > 0) throw new CheckFailed(problems);
      return `governor ${kanon.governor}, ${kanon.vdrs.length} VDR(s) registered`;
    }),
    await allowlistRow(f, c, kanonTimelock),
  );
  for (const v of c.vdrs) {
    rows.push(
      await row(`vdr ${v.name} (verify-vdr)`, async () => {
        const a = f.vdrs[v.name];
        if (a === undefined) throw new Error("not in the deployment file");
        const report = await vetVdr({ info: a.info, kanonTimelock, pauser: c.pauser, resolver, fromBlock: f.firstBlock });
        if (report.problems.length > 0) throw new CheckFailed(report.problems);
        return report.registered ? "registered in the resolver" : "not registered yet, so checked as a fresh stack";
      }),
    );
  }
  rows.push(
    await row("pauser", async () => {
      const report = await vetPauserSafe(c.pauser, { owners: c.pauserOwners, threshold: c.pauserThreshold });
      if (report.problems.length > 0) throw new CheckFailed(report.problems);
      return `Safe 1.4.1 ${c.pauser}, ${report.threshold} of ${report.owners.length} as configured, no module or guard`;
    }),
    await row("verifier", async () => {
      const verifier = await ethers.getContractAt("IKanonNrVerifier", f.nrVerifier ?? ZeroAddress);
      const vkeyHash = (await verifier.VKEY_HASH()).toLowerCase();
      if (vkeyHash !== c.verifierVkeyHash) throw new Error(`${f.nrVerifier} has VKEY_HASH ${vkeyHash}, the config's verifierVkeyHash is ${c.verifierVkeyHash}`);
      if (c.production && (vkeyHash === DEV_VKEY_HASH || (await verifier.IS_DEV()))) throw new Error(`${f.nrVerifier} is the dev verifier`);
      return `${f.nrVerifier} has VKEY_HASH ${vkeyHash}, the config's`;
    }),
    await row("wiring", async () => {
      if (vetted.kanon === undefined) throw new Error("needs the kanon root row, which did not finish");
      const problems = await wiringProblems(t, f, vetted.kanon);
      if (problems.length > 0) throw new CheckFailed(problems);
      return "every address in the deployment file is what the chain wires, and the registered records are the config's";
    }),
    await row("kanon matches the config", async () => {
      const problems = await governanceMismatches("kanon", kanonAddresses, c.kanon, f.firstBlock);
      if (problems.length > 0) throw new CheckFailed(problems);
      return "members and voting settings";
    }),
  );
  for (const v of c.vdrs) {
    rows.push(
      await row(`vdr ${v.name} matches the config`, async () => {
        if (f.vdrs[v.name] === undefined) throw new Error("not in the deployment file");
        const problems = await vdrMismatches(f, v, c.production);
        if (problems.length > 0) throw new CheckFailed(problems);
        return "members, voting settings, name, endpoint, governance org id, grace and verifier";
      }),
    );
  }
  return rows;
}

async function blockSeconds(): Promise<number | null> {
  const latest = await ethers.provider.getBlock("latest");
  if (latest === null || latest.number < 2) return null;
  // never block 0, its timestamp is whatever the genesis file says, 0 on a fresh local chain
  const span = Math.min(latest.number - 1, 100);
  const earlier = await ethers.provider.getBlock(latest.number - span);
  return earlier === null ? null : (latest.timestamp - earlier.timestamp) / span;
}

function about(seconds: number): string {
  if (seconds < 120) return `about ${Math.round(seconds)} s`;
  if (seconds < 7200) return `about ${Math.round(seconds / 60)} min`;
  if (seconds < 172_800) return `about ${(seconds / 3600).toFixed(1)} h`;
  return `about ${(seconds / 86_400).toFixed(1)} days`;
}

function voters(g: GovernanceConfig): string[] {
  return g.members.slice(0, Math.max(MIN_FOR_VOTES, Math.ceil((g.members.length * g.quorumPercent) / 100)));
}

const PROPOSAL_STATES = ["Pending", "Active", "Canceled", "Defeated", "Succeeded", "Queued", "Expired", "Executed"] as const;
const CANCELED = 2;
const DEFEATED = 3;
const SUCCEEDED = 4;
const QUEUED = 5;
const EXPIRED = 6;
const EXECUTED = 7;

function proposalIdOf(p: Proposal, description: string): bigint {
  return BigInt(keccak256(AbiCoder.defaultAbiCoder().encode(["address[]", "uint256[]", "bytes[]", "bytes32"], [p.targets, p.values, p.calldatas, id(description)])));
}

async function executedProposal(governor: string, p: Proposal, g: GovernanceConfig): Promise<boolean> {
  const contract = await ethers.getContractAt("KanonGovernor", governor);
  for (const member of g.members) {
    const proposalId = proposalIdOf(p, withProposer(p.description, member));
    if ((await contract.proposalSnapshot(proposalId)) !== 0n && Number(await contract.state(proposalId)) === EXECUTED) return true;
  }
  return false;
}

/**
 * The steps of `p` still to run, read from the chain. A proposal that is Canceled, Defeated or Expired can never be
 * made again, so the next member proposes it, which gives it a new id.
 */
async function proposalCommands(governor: string, p: Proposal, g: GovernanceConfig, seconds: number | null): Promise<string[]> {
  const list = (xs: readonly (string | bigint)[]): string => `'[${xs.join(",")}]'`;
  const args = `${list(p.targets)} ${list(p.values)} ${list(p.calldatas)}`;
  const send = (who: string): string => `cast send --rpc-url "$RPC" --legacy --gas-price 0 --account <keystore of ${who}> ${governor}`;
  const takes = (blocks: number): string => (seconds === null ? "" : `, ${about(blocks * seconds)}`);
  const contract = await ethers.getContractAt("KanonGovernor", governor);
  for (const proposer of g.members) {
    const description = withProposer(p.description, proposer);
    const descriptionHash = id(description);
    const proposalId = proposalIdOf(p, description);
    const state = (await contract.proposalSnapshot(proposalId)) === 0n ? null : Number(await contract.state(proposalId));
    if (state === CANCELED || state === DEFEATED || state === EXPIRED) continue;
    const stateCall = `cast call --rpc-url "$RPC" ${governor} 'state(uint256)(uint8)' ${proposalId}`;
    const lines =
      state === null
        ? [
            `    ${send(proposer)} 'propose(address[],uint256[],bytes[],string)' ${args} '${description}'`,
            `    # proposal ${proposalId}, its state: ${stateCall}`,
          ]
        : [`    # proposal ${proposalId} is already on chain, its state was ${state} (${PROPOSAL_STATES[state]}): ${stateCall}`];
    if (state === null || state < SUCCEEDED) {
      const left: string[] = [];
      for (const v of voters(g)) if (state === null || !(await contract.hasVoted(proposalId, v))) left.push(v);
      if (left.length > 0) {
        lines.push(
          `    # vote when the state is 1 (Active), ${g.votingDelay + 1} block(s) after the proposal${takes(g.votingDelay + 1)}. ${left.length} members vote FOR:`,
          ...left.map((v) => `    ${send(v)} 'castVote(uint256,uint8)' ${proposalId} 1`),
        );
      }
    }
    if (state === null || state <= SUCCEEDED) {
      lines.push(
        `    # queue when the state is 4 (Succeeded), ${g.votingPeriod} block(s) later${takes(g.votingPeriod)}. Anyone can:`,
        `    ${send(proposer)} 'queue(address[],uint256[],bytes[],bytes32)' ${args} ${descriptionHash}`,
      );
    }
    if (state === null || state <= QUEUED) {
      lines.push(
        `    # execute ${g.timelockDelay} s after the queue, from an account and not a contract wallet. Anyone can. The state is 7 (Executed) then:`,
        `    ${send(proposer)} 'execute(address[],uint256[],bytes[],bytes32)' ${args} ${descriptionHash}`,
      );
    }
    return lines;
  }
  return ["    # each member's proposal of this is Canceled, Defeated or Expired, so it needs a new description"];
}

function governanceDidDocument(keys: string[]): IKanonDidRegistry.DidDocumentStruct {
  return {
    verificationMethods: keys.map((publicKey, i) => ({ id: encodeBytes32String(`board-${i + 1}`), vmType: SECP256K1, publicKey })),
    authentication: [],
    assertionMethod: [],
    keyAgreement: [],
    capabilityInvocation: [],
    capabilityDelegation: [],
    services: [],
  };
}

/** A harmless Kanon proposal: the timelock calls its own getMinDelay(). It touches no VDR stack and no role. */
export async function practiceProposal(kanonTimelock: string): Promise<Proposal> {
  const timelock = await ethers.getContractAt("KanonTimelockV2", kanonTimelock);
  return {
    targets: [kanonTimelock],
    values: [0n],
    calldatas: [timelock.interface.encodeFunctionData("getMinDelay")],
    description: "Practice before the allowlist handover: the Kanon timelock reads its own delay",
  };
}

/** Points a kanon-<chain id> network at $RPC through the variable hardhat.config.ts reads, so a member runs the command as printed against their own node. */
function hardhatRun(networkName: string, env: string[], script: string): string {
  const rpc = networkName.startsWith("kanon-") ? `KANON_${networkName.slice("kanon-".length)}_RPC_URL` : null;
  return [...(rpc === null ? [] : [`${rpc}="$RPC"`]), ...env, `npx hardhat run ${script} --network ${networkName}`].join(" ");
}

export function verifyCommand(t: Target): string {
  const name = t.loaded.config.network;
  const env = [`KANON_NETWORK_CONFIG=${t.configFile}`];
  if (t.deploymentPath !== defaultDeploymentPath(name)) env.push(`KANON_DEPLOYMENT_FILE=${t.deploymentPath}`);
  return hardhatRun(name, [...env, "MODE=verify"], "scripts/v2/deploy-network.ts");
}

/** True once the Kanon timelock owns the allowlist, or the chain has none to hand over. */
async function handedOver(f: DeploymentFile, kanon: GovernanceAddresses): Promise<boolean> {
  if (f.deployAllowlistHandover !== "pending") return true;
  const owner = await (await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS)).owner();
  return getAddress(owner) === getAddress(kanon.timelock);
}

async function allowlistSteps(t: Target, f: DeploymentFile, kanon: GovernanceAddresses, seconds: number | null): Promise<string[]> {
  const c = t.loaded.config;
  if (f.deployAllowlist === null) return ["", "Deploy allowlist: this chain has none, so there is nothing to hand over or remove."];
  const allowlist = await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS);
  const owner = getAddress(await allowlist.owner());
  const lines = [""];
  if (f.deployAllowlistHandover === "pending") {
    lines.push(
      "v1 allowlist handover (docs/v2/OPERATIONS.md section 8, Allowlist ownership on 55055):",
      `  1. done: the v1 owner added the deploy key ${f.deployKey}.`,
      "  2. done: the deploy.",
    );
    if (owner === getAddress(kanon.timelock)) lines.push("  3 and 4. done: the Kanon timelock owns the allowlist.");
    else {
      const practice = await practiceProposal(kanon.timelock);
      const practiced = await executedProposal(kanon.governor, practice, c.kanon);
      lines.push(
        `  3. getMinDelay of the Kanon timelock must print ${c.kanon.timelockDelay}, verify must show only the allowlist row as PENDING, and each Kanon member finds their own address in the kanon members row of the plan:`,
        `    cast call --rpc-url "$RPC" ${kanon.timelock} 'getMinDelay()(uint256)'`,
        `    ${verifyCommand(t)}`,
      );
      if (practiced) lines.push("     The practice proposal is done: the Kanon members passed one with the real settings.");
      else {
        lines.push(
          "     Then the Kanon members pass this harmless practice proposal with the real settings, which proves they can before the allowlist depends on it:",
          ...(await proposalCommands(kanon.governor, practice, c.kanon, seconds)),
        );
      }
      lines.push(
        practiced
          ? `  4. The v1 owner ${owner} hands it to the Kanon timelock. One step with no accept, so a wrong address loses the allowlist for good:`
          : "  4. The v1 owner's handover is printed once the practice proposal is Executed.",
      );
      if (practiced) {
        lines.push(
          `    cast send --rpc-url "$RPC" --legacy --gas-price 0 --account <keystore of ${owner}> ${DEPLOY_ALLOWLIST_ADDRESS} 'transferOwnership(address)' ${kanon.timelock}`,
          `    cast call --rpc-url "$RPC" ${DEPLOY_ALLOWLIST_ADDRESS} 'owner()(address)'   # must print ${kanon.timelock}`,
        );
      }
    }
    lines.push("  5. From then on deployers change only through Kanon proposals (scripts/v2/propose-deployers.ts).");
  } else {
    lines.push("Deploy allowlist: deployKanon handed it to the Kanon timelock, so deployers change only through Kanon proposals.");
  }
  const remove = [...new Set([getAddress(f.deployKey), ...c.removeAfterDeploy])];
  const keep = new Set(c.keepDeployers);
  const all = (await allowlist.getAllDeployers()).map((a) => getAddress(a)).filter((a) => !keep.has(a));
  const listed: string[] = [];
  for (const a of remove) if (all.includes(a) || (await allowlist.canDeploy(a))) listed.push(a);
  const unexpected = all.filter((a) => !remove.includes(a));
  if (unexpected.length > 0) {
    lines.push(`  6. Held back: ${unexpected.join(", ")} can deploy, but the config lists it nowhere. Find out why first, verify fails on it.`);
  } else if (listed.length === 0) lines.push(`  6. done: ${remove.join(", ")} can no longer deploy.`);
  else if (!(await handedOver(f, kanon))) lines.push(`  6. After step 4, a Kanon proposal removes ${listed.join(", ")}. It is printed then.`);
  else {
    const p = await buildAllowlistProposal("remove", listed);
    lines.push(
      `  6. After the last create that needs the deploy key, a Kanon proposal removes ${listed.join(", ")}, the proposal ` +
        `propose-deployers.ts builds with KANON_ALLOWLIST_ACTION=remove KANON_ALLOWLIST_ADDRESSES=${listed.join(",")}. ` +
        "archive-1 must run the plugin jar of docs/v2/DEPLOY.md section 4 first, or Blockscout replays the v2 deploy wrong:",
      ...(await proposalCommands(kanon.governor, p, c.kanon, seconds)),
    );
  }
  lines.push(
    "  7. Check every node, then verify:",
    `    cast call --rpc-url <node> ${DEPLOY_ALLOWLIST_ADDRESS} 'getAllDeployers()(address[])'   # only keepDeployers after step 6`,
    `    cast call --rpc-url <node> ${DEPLOY_ALLOWLIST_ADDRESS} 'canDeploy(address)(bool)' ${f.deployKey}   # false after step 6`,
    `    ${verifyCommand(t)}`,
  );
  return lines;
}

async function vdrSteps(t: Target, f: DeploymentFile, v: VdrConfig, kanon: GovernanceAddresses, resolver: string, seconds: number | null): Promise<string[]> {
  const c = t.loaded.config;
  const a = f.vdrs[v.name];
  if (a === undefined) return [];
  const registry = await ethers.getContractAt("KanonResolverRegistry", resolver);
  const registered = (await registry.exists(v.name)) && getAddress(await registry.infoOf(v.name)) === getAddress(a.info);
  const lines = ["", `VDR ${v.name}:`];
  if (registered) lines.push("  registerVdr: done.");
  else if (!(await handedOver(f, kanon))) {
    lines.push("  registerVdr, a Kanon proposal: printed after handover step 4, since the members' check fails on the allowlist owner until then.");
  } else {
    const check = hardhatRun(
      c.network,
      [
        `KANON_VET_INFO=${a.info}`,
        `KANON_VET_KANON_TIMELOCK=${kanon.timelock}`,
        `KANON_VET_PAUSER=${c.pauser}`,
        `KANON_VET_RESOLVER=${resolver}`,
        `KANON_VET_FROM_BLOCK=${f.firstBlock}`,
      ],
      "scripts/v2/verify-vdr.ts",
    );
    lines.push(
      "  registerVdr, a Kanon proposal. Each member checks the stack before voting (docs/v2/OPERATIONS.md section 1):",
      `    ${check}`,
      ...(await proposalCommands(kanon.governor, await registerVdrProposal(resolver, v.name, a.info, v.metadataURI), c.kanon, seconds)),
    );
  }
  if (!registered) {
    lines.push(
      "  governance org DID, a VDR proposal: printed once registerVdr is executed, run MODE=verify again then. Until then no VDR proposal, " +
        "pause or other call may touch this stack, or the members' check fails it for good (docs/v2/DEPLOY.md 3.10).",
    );
    return lines;
  }
  const status = Number((await (await ethers.getContractAt("KanonDidRegistry", a.didRegistry)).stateOf(v.governanceOrgId)).didStatus);
  if (status !== 0) lines.push(`  governance org DID: registered, ${DID_STATUS[status]}.`);
  else {
    const p = await governanceDidProposal(v.name, a.orgRegistry, a.didRegistry, governanceDidDocument(v.governanceDidKeys));
    lines.push(`  governance org DID, a ${v.name} VDR proposal (docs/v2/OPERATIONS.md section 7):`, ...(await proposalCommands(a.governor, p, v, seconds)));
  }
  return lines;
}

/** Leaves out the steps the chain shows done, and those not due yet. */
export async function followUps(t: Target, f: DeploymentFile): Promise<string[]> {
  const kanon = f.kanon;
  const resolver = f.resolverRegistry;
  if (f.status !== "deployed" || kanon === undefined || resolver === undefined) return [];
  const seconds = await blockSeconds();
  const blockTime = seconds === null ? "The block time is not known yet" : `Blocks come every ${seconds.toFixed(1)} s`;
  const url = "url" in network.config ? network.config.url : "<the node's RPC URL>";
  const lines = [
    "",
    `Next steps (docs/v2/DEPLOY.md). ${blockTime}. Replace each <keystore of ...> with that account's cast keystore (or --ledger).`,
    "RPC is a node of this chain. The read gateway serves every cast call and verify line, but each cast send needs a node that takes writes",
    `(docs/v2/DEPLOY.md section 1). This deploy used ${url}:`,
    `  export RPC=${url}`,
    ...(await allowlistSteps(t, f, kanon, seconds)),
  ];
  for (const v of t.loaded.config.vdrs) lines.push(...(await vdrSteps(t, f, v, kanon, resolver, seconds)));
  return lines;
}

export type Mode = "plan" | "deploy" | "verify";

/** Prints the member steps only when no verify row is FAIL, so no command for an irreversible step follows a FAIL. */
export async function run(mode: Mode, t: Target, log: (line: string) => void = console.log): Promise<boolean> {
  if (mode === "plan") return plan(t, log);
  if (mode === "deploy") await deployNetwork(t, { log });
  const rows = await verifyNetwork(t);
  log("");
  printRows(log, "verify", rows);
  if (rows.some((r) => r.status === "fail")) {
    log("");
    log("No member steps while a row is FAIL (PENDING is fine): do not hand the allowlist over and do not register a VDR. Find the cause first (docs/v2/DEPLOY.md section 5).");
    return false;
  }
  for (const line of await followUps(t, readDeployment(t.deploymentPath))) log(line);
  return true;
}

async function main(): Promise<void> {
  const configFile = process.env.KANON_NETWORK_CONFIG ?? "";
  const mode = process.env.MODE;
  if (configFile === "" || (mode !== "plan" && mode !== "deploy" && mode !== "verify")) {
    throw new Error("set KANON_NETWORK_CONFIG to a config in deploy/v2/networks and MODE to plan, deploy or verify");
  }
  const loaded = loadNetworkConfig(configFile);
  const t: Target = { configFile, loaded, deploymentPath: process.env.KANON_DEPLOYMENT_FILE || defaultDeploymentPath(loaded.config.network) };
  if (!(await run(mode, t))) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
