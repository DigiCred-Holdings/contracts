import { expect } from "chai";
import { ethers, network } from "hardhat";
import { existsSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SnapshotRestorer, mine, setCode, setStorageAt, takeSnapshot } from "@nomicfoundation/hardhat-network-helpers";
import { HardhatEthersSigner } from "@nomicfoundation/hardhat-ethers/signers";
import { Block, BlockTag, Filter, FilterByBlockHash, Interface, Log, SigningKey, ZeroAddress, encodeBytes32String, getAddress, zeroPadValue } from "ethers";
import { KanonDeployment, deployVdr, governanceDidProposal, registerVdrProposal, registerVdrViaKanon } from "../../scripts/v2/deploy";
import {
  RecordStage,
  Row,
  RunOptions,
  SourceStatus,
  Target,
  defaultDeploymentPath,
  deployNetwork,
  followUps,
  gitSource,
  plan,
  planSteps,
  practiceProposal,
  preflight,
  readDeployment,
  run,
  verifyCommand,
  verifyNetwork,
} from "../../scripts/v2/deploy-network";
import { DEPLOY_ALLOWLIST_ADDRESS, proposeAndExecute, requiresDeployAllowlist, withProposer } from "../../scripts/v2/lib";
import { loadNetworkConfig, realNetworkProblem } from "../../scripts/v2/network-config";
import {
  SAFE_FALLBACK_HANDLER_RUNTIME_HASH,
  SAFE_FALLBACK_HANDLER_SLOT,
  SAFE_GUARD_SLOT,
  SAFE_L2_RUNTIME_HASH,
  SAFE_PROXY_RUNTIME_HASH,
} from "../../scripts/v2/pauser-safe";
import { buildAllowlistProposal } from "../../scripts/v2/propose-deployers";
import { DEV_VKEY_HASH, trackedCircuit, verifierBuild, verifierKeyMismatches } from "../../scripts/v2/verifier-key";
import { implementationOf, vetFromBlock } from "../../scripts/v2/verify-vdr";
import { KanonGovernor } from "../../typechain-types";
import { deployMockVerifier } from "./helpers";
import { predeploy } from "./platformHelpers";
import v1 from "./vectors/account-permissions-v1.json";
import safeBuild from "./vectors/safe-1.4.1.json";

const PAUSER = getAddress("0x0000000000000000000000000000000000005afe");
const SAFE_SINGLETON = getAddress("0x0000000000000000000000000000000000005af1");
const SAFE_HANDLER = getAddress("0x0000000000000000000000000000000000005af2");
const BOARD_KEY = SigningKey.computePublicKey("0x" + "11".repeat(32), true);
const TEMPLATES = join(__dirname, "..", "..", "deploy", "v2", "networks");
const COMMIT = "1".repeat(40);
const CLEAN: SourceStatus = { commit: COMMIT, changed: [] };
const SAFE = new Interface([
  "function setup(address[] owners, uint256 threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function enableModule(address module)",
]);

function failing(rows: Row[]): string[] {
  return rows.filter((r) => r.status === "fail").map((r) => r.check);
}

function rowOf(rows: Row[], check: string): Row {
  const found = rows.find((r) => r.check === check);
  if (found === undefined) throw new Error(`no row ${check}`);
  return found;
}

function notPassing(rows: Row[]): [string, string][] {
  return rows.filter((r) => r.status !== "pass").map((r): [string, string] => [r.check, r.status]);
}

const quiet = (): void => {};

function stopAt(key: string, stage: RecordStage, seen: string[] = []): RunOptions {
  return {
    log: quiet,
    onRecord: (k, s) => {
      seen.push(`${k} ${s}`);
      if (k === key && s === stage) throw new Error(`stopped at ${key} ${stage}`);
    },
  };
}

async function impersonate<T>(address: string, f: (signer: HardhatEthersSigner) => Promise<T>): Promise<T> {
  await ethers.provider.send("hardhat_impersonateAccount", [address]);
  await ethers.provider.send("hardhat_setBalance", [address, "0x56BC75E2D63100000"]);
  try {
    return await f(await ethers.getSigner(address));
  } finally {
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [address]);
  }
}

/** The Safe deploy-safe.mjs makes: SafeProxy 1.4.1 over SafeL2 1.4.1, set up with no delegatecall and the stock handler. */
async function installSafe(at: string, owners: string[], threshold: number, from: HardhatEthersSigner): Promise<void> {
  await setCode(SAFE_SINGLETON, safeBuild.safeL2);
  await setCode(SAFE_HANDLER, safeBuild.compatibilityFallbackHandler);
  await setCode(at, safeBuild.safeProxy);
  await setStorageAt(at, 0, zeroPadValue(SAFE_SINGLETON, 32));
  const setup = SAFE.encodeFunctionData("setup", [owners, threshold, ZeroAddress, "0x", SAFE_HANDLER, ZeroAddress, 0, ZeroAddress]);
  await (await from.sendTransaction({ to: at, data: setup })).wait();
}

describe("v2 deploy-network", function () {
  const dir = mkdtempSync(join(tmpdir(), "kanon-deploy-network-"));
  let files = 0;
  let s: HardhatEthersSigner[];
  let genesis: string;
  let snapshot: SnapshotRestorer;
  let safeOwners: string[];

  before(async function () {
    s = await ethers.getSigners();
    genesis = (await ethers.provider.getBlock(0))?.hash ?? "";
    safeOwners = [s[10].address, s[11].address, s[12].address];
  });

  beforeEach(async function () {
    snapshot = await takeSnapshot();
    await installSafe(PAUSER, safeOwners, 2, s[9]);
  });

  afterEach(async function () {
    await snapshot.restore();
  });

  after(function () {
    for (const f of readdirSync(dir)) unlinkSync(join(dir, f));
    rmdirSync(dir);
  });

  function base(): Record<string, unknown> {
    const members = [s[1].address, s[2].address, s[3].address];
    return {
      network: "hardhat",
      chainId: 31337,
      genesisHash: genesis,
      production: false,
      deployKey: s[0].address,
      pauser: PAUSER,
      pauserOwners: safeOwners,
      pauserThreshold: 2,
      devVerifier: true,
      verifierVkeyHash: DEV_VKEY_HASH,
      kanon: { members, votingDelay: 1, votingPeriod: 5, quorumPercent: 50, timelockDelay: 60 },
      vdrs: [
        {
          name: "wyedu",
          governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301",
          governanceOrgName: "Wyoming Education Governance",
          endpoint: "https://governance.wyedu.example",
          metadataURI: "",
          graceSeconds: 60,
          governanceDidKeys: [BOARD_KEY],
          members,
          votingDelay: 1,
          votingPeriod: 5,
          quorumPercent: 51,
          timelockDelay: 60,
        },
      ],
      removeAfterDeploy: [],
      keepDeployers: [],
    };
  }

  function withKanon(change: Record<string, unknown>): Record<string, unknown> {
    const c = base();
    return { ...c, kanon: { ...(c.kanon as Record<string, unknown>), ...change } };
  }

  function withVdr(change: Record<string, unknown>): Record<string, unknown> {
    const c = base();
    return { ...c, vdrs: [{ ...(c.vdrs as Record<string, unknown>[])[0], ...change }] };
  }

  function configFile(config: Record<string, unknown>): string {
    files++;
    const file = join(dir, `config-${files}.json`);
    writeFileSync(file, JSON.stringify(config, null, 2));
    return file;
  }

  function target(config: Record<string, unknown>, source: SourceStatus = CLEAN): Target {
    const file = configFile(config);
    return { configFile: file, loaded: loadNetworkConfig(file), deploymentPath: join(dir, `deployment-${files}.json`), source };
  }

  function keysOf(t: Target): string[] {
    return planSteps(t.loaded.config, { isDev: true, vkeyHash: "0x" }).map((step) => step.key);
  }

  async function governorOf(address: string): Promise<KanonGovernor> {
    return ethers.getContractAt("KanonGovernor", address);
  }

  it("refuses a wrong network, chain id or genesis hash before it sends anything", async function () {
    const t = target({ ...base(), network: "kanon-55056", chainId: 55056, genesisHash: "0x" + "ab".repeat(32) });
    const rows = await preflight(t, "deploy");
    expect(failing(rows)).to.deep.equal(["network", "chain id", "genesis hash"]);
    expect(rowOf(rows, "chain id").detail).to.equal("the node is on chain 31337, the config says 55056");
    expect(rowOf(rows, "genesis hash").detail).to.equal(`block 0 is ${genesis}, the config pins 0x${"ab".repeat(32)}`);

    const nonce = await s[0].getNonce();
    await expect(deployNetwork(t, { log: quiet })).to.be.rejectedWith("preflight failed, nothing was sent");
    expect(await s[0].getNonce()).to.equal(nonce);
  });

  it("refuses fewer than 3 distinct members, a member twice and the deploy key as a member", async function () {
    let rows = await preflight(target(withKanon({ members: [s[1].address, s[2].address] })), "deploy");
    expect(failing(rows)).to.deep.equal(["members"]);
    expect(rowOf(rows, "members").problems).to.deep.equal(["kanon: needs at least 3 distinct members, got 2"]);

    rows = await preflight(target(withKanon({ members: [s[1].address, s[1].address, s[2].address] })), "deploy");
    expect(rowOf(rows, "members").problems).to.deep.equal(["kanon: needs at least 3 distinct members, got 2", "kanon: lists a member twice"]);

    rows = await preflight(target(withKanon({ members: [s[0].address, s[1].address, s[2].address] })), "deploy");
    expect(rowOf(rows, "members").problems).to.deep.equal([`kanon: the deploy key ${s[0].address} must not be a member`]);
  });

  it("checks the pauser is a Safe 1.4.1 with the configured signers, and that nothing else acts for it", async function () {
    for (const [code, hash] of [
      [safeBuild.safeProxy, SAFE_PROXY_RUNTIME_HASH],
      [safeBuild.safeL2, SAFE_L2_RUNTIME_HASH],
      [safeBuild.compatibilityFallbackHandler, SAFE_FALLBACK_HANDLER_RUNTIME_HASH],
    ]) {
      expect(ethers.keccak256(code)).to.equal(hash);
    }
    expect(ethers.id("guard_manager.guard.address")).to.equal(SAFE_GUARD_SLOT);
    expect(ethers.id("fallback_manager.handler.address")).to.equal(SAFE_FALLBACK_HANDLER_SLOT);
    const pauser = async (config: Record<string, unknown> = base()): Promise<Row> => rowOf(await preflight(target(config), "deploy"), "pauser");
    expect((await pauser()).detail).to.equal(`Safe 1.4.1 ${PAUSER}, 2 of 3 as configured, no module or guard`);

    expect((await pauser({ ...base(), pauser: s[5].address })).problems).to.deep.equal([`${s[5].address} has no code, the pauser has to be a Safe`]);
    // what the earlier check took: any code that answers getThreshold() with 2
    const fake = getAddress("0x0000000000000000000000000000000000005af3");
    await setCode(fake, "0x60025f5260205ff3");
    expect((await pauser({ ...base(), pauser: fake })).problems[0]).to.match(/^0x0+5[aA][fF]3 does not run the SafeProxy 1\.4\.1 runtime/);

    expect((await pauser({ ...base(), pauserOwners: [s[10].address, s[11].address, s[13].address] })).problems).to.deep.equal([
      `${PAUSER}: owners are [${safeOwners.join(", ")}], the config says [${s[10].address}, ${s[11].address}, ${s[13].address}]`,
    ]);
    expect((await pauser({ ...base(), pauserThreshold: 3 })).problems).to.deep.equal([`${PAUSER}: threshold is 2, the config says 3`]);

    const clean = await takeSnapshot();
    await impersonate(PAUSER, (safe) => safe.sendTransaction({ to: PAUSER, data: SAFE.encodeFunctionData("enableModule", [s[14].address]) }));
    expect((await pauser()).problems).to.deep.equal([`${PAUSER}: has modules [${s[14].address}], which act without the signers`]);
    await clean.restore();

    await setStorageAt(PAUSER, SAFE_GUARD_SLOT, zeroPadValue(s[15].address, 32));
    await setStorageAt(PAUSER, SAFE_FALLBACK_HANDLER_SLOT, zeroPadValue(fake, 32));
    expect((await pauser()).problems).to.deep.equal([
      `${PAUSER}: has a guard ${s[15].address}`,
      `${PAUSER}: fallback handler ${fake} is not the CompatibilityFallbackHandler 1.4.1`,
    ]);
    await setStorageAt(PAUSER, 0, zeroPadValue(SAFE_HANDLER, 32));
    expect((await pauser()).problems).to.deep.equal([`${PAUSER}: its singleton ${SAFE_HANDLER} does not run SafeL2 1.4.1`]);
  });

  it("ties the verifier to the configured key: VKEY_HASH, the vkey.json it hashes and the key points of the build", async function () {
    const build = await verifierBuild();
    const tracked = trackedCircuit();
    expect([build.vkeyHash, tracked.vkeyHash, tracked.vkeyFileHash]).to.deep.equal([DEV_VKEY_HASH, DEV_VKEY_HASH, DEV_VKEY_HASH]);
    expect(verifierKeyMismatches(build, tracked)).to.deep.equal([]);

    const constants = new Map(build.constants);
    constants.set("alphax", "1");
    constants.set("IC7x", "2");
    expect(verifierKeyMismatches({ ...build, constants }, tracked)).to.deep.equal([
      `the KanonNrVerifierV2 build does not verify with ${tracked.vkeyFile}: alphax, IC7x differ`,
    ]);
    const other = "0x" + "22".repeat(32);
    expect(verifierKeyMismatches(build, { ...tracked, vkeyFileHash: other })).to.deep.equal([
      `${tracked.vkeyFile} hashes to ${other}, but circom/v2/manifest.json says vkeyHash ${DEV_VKEY_HASH}`,
    ]);
    // the label flipped by hand on the dev key: IS_DEV false and "dev": false pass every label check, not the config
    const relabelled = verifierKeyMismatches({ ...build, isDev: false }, { ...tracked, isDev: false });
    expect(relabelled).to.deep.equal([]);
    let rows = await preflight(target({ ...base(), production: true, devVerifier: false }), "deploy");
    expect(failing(rows)).to.deep.equal(["verifier"]);
    expect(rowOf(rows, "verifier").problems).to.deep.equal([
      "a production network needs the trusted setup verifier (IS_DEV false, docs/v2/REVOCATION.md section 4), this build has the dev one",
      `${DEV_VKEY_HASH} is the dev setup that one machine ran, never on a production network`,
    ]);

    rows = await preflight(target({ ...base(), verifierVkeyHash: other }), "deploy");
    expect(failing(rows)).to.deep.equal(["verifier"]);
    expect(rowOf(rows, "verifier").problems).to.deep.equal([
      `the KanonNrVerifierV2 build has VKEY_HASH ${DEV_VKEY_HASH}, the config's verifierVkeyHash is ${other}`,
    ]);

    rows = await preflight(target({ ...base(), production: true, devVerifier: true }), "deploy");
    expect(rowOf(rows, "config").problems).to.deep.equal(["devVerifier must be false on a production network"]);
    rows = await preflight(target({ ...base(), devVerifier: false }), "deploy");
    expect(rowOf(rows, "verifier").problems).to.deep.equal(["this build has the dev verifier, set devVerifier to true to deploy it on a dev network"]);
    expect(rowOf(await preflight(target(base()), "deploy"), "verifier").detail).to.equal(
      `KanonNrVerifierV2 with IS_DEV true and VKEY_HASH ${DEV_VKEY_HASH}, the keccak256 of circom/v2/kanon_nonrev_v2_DEV.vkey.json and the config's`,
    );
  });

  it("refuses uncommitted changes on a production network, and a resume from another commit or build", async function () {
    const dirty: SourceStatus = { commit: COMMIT, changed: ["contracts/v2/verifiers/KanonNrVerifierV2.sol", "circom/v2/manifest.json"] };
    let rows = await preflight(target(base(), dirty), "deploy");
    expect(rowOf(rows, "source").detail).to.equal(
      `commit ${COMMIT} and 2 uncommitted change(s), allowed on a dev network: contracts/v2/verifiers/KanonNrVerifierV2.sol, circom/v2/manifest.json`,
    );
    rows = await preflight(target({ ...base(), production: true, devVerifier: false }, dirty), "deploy");
    expect(rowOf(rows, "source").status).to.equal("fail");
    expect(rowOf(rows, "source").detail).to.equal(
      `2 tracked file(s) differ from commit ${COMMIT}: contracts/v2/verifiers/KanonNrVerifierV2.sol, circom/v2/manifest.json. ` +
        "Production deploys only a clean, pushed and tagged commit (docs/v2/DEPLOY.md section 2)",
    );
    expect(gitSource().commit).to.match(/^[0-9a-f]{40}$/);

    const t = target(base());
    await expect(deployNetwork(t, stopAt("kanon.governor", "confirmed"))).to.be.rejectedWith("stopped at kanon.governor confirmed");
    const file = readDeployment(t.deploymentPath);
    expect(file.source).to.deep.equal(CLEAN);
    expect(Object.keys(file.buildInfo)).to.include("contracts/v2/verifiers/KanonNrVerifierV2.sol:KanonNrVerifierV2");
    const later = "2".repeat(40);
    rows = await preflight({ ...t, source: { commit: later, changed: [] } }, "deploy");
    expect(failing(rows)).to.deep.equal(["deployment file"]);
    expect(rowOf(rows, "deployment file").problems).to.deep.equal([`the deploy started from commit ${COMMIT}, this checkout is at ${later}`]);

    const fqn = "contracts/v2/governance/KanonGovernor.sol:KanonGovernor";
    writeFileSync(t.deploymentPath, JSON.stringify({ ...file, buildInfo: { ...file.buildInfo, [fqn]: "another" } }));
    expect(rowOf(await preflight(t, "deploy"), "deployment file").problems).to.deep.equal([`the build changed since the deploy started: ${fqn}`]);
  });

  it("refuses a wrong first key, a deploy key tx in the pool, a file of another chain, voting settings outside the policy and an allowlist owned by another", async function () {
    let rows = await preflight(target({ ...base(), deployKey: s[4].address }), "deploy");
    expect(rowOf(rows, "deploy key").detail).to.equal(`the first key is ${s[0].address}, the config's deployKey is ${s[4].address}`);

    await network.provider.send("evm_setAutomine", [false]);
    try {
      await s[0].sendTransaction({ to: s[0].address });
      rows = await preflight(target(base()), "deploy");
      expect(rowOf(rows, "deploy key nonce").detail).to.equal("1 tx of the deploy key are still in the pool, wait until they are mined");
    } finally {
      await network.provider.send("evm_setAutomine", [true]);
      await mine(1);
    }

    rows = await preflight(target(withKanon({ votingPeriod: 0, timelockDelay: 7 * 86_400 + 1 })), "deploy");
    expect(failing(rows)).to.deep.equal(["voting settings"]);
    expect(rowOf(rows, "voting settings").problems).to.deep.equal([
      "kanon: votingPeriod is 0 blocks, policy allows 1 to 120960",
      "kanon: timelockDelay is 604801 s, policy allows 1 to 604800",
    ]);

    const t = target(base());
    writeFileSync(t.deploymentPath, JSON.stringify({ status: "deploying", configHash: t.loaded.hash, chainId: "1", genesisHash: genesis, deployKey: s[0].address, contracts: {} }));
    expect(rowOf(await preflight(t, "deploy"), "deployment file").detail).to.equal(`${t.deploymentPath} is from another chain or deploy key`);

    await predeploy(s[5].address, [s[0].address]);
    rows = await preflight(target(base()), "deploy");
    expect(failing(rows)).to.deep.equal(["deploy permission"]);
    expect(rowOf(rows, "deploy permission").detail).to.equal(
      `KanonDeployAllowlist is owned by ${s[5].address}, but deployKanon hands it to the Kanon timelock, so the deploy key has to own it`,
    );
  });

  it("refuses any placeholder left in the config", async function () {
    const c = withKanon({ votingPeriod: "<pending: blocks>" });
    c.pauser = "<pending: the pauser Safe>";
    const rows = await preflight(target(c), "plan");
    expect(rowOf(rows, "placeholders").problems).to.deep.equal(["pauser: <pending: the pauser Safe>", "kanon.votingPeriod: <pending: blocks>"]);
    expect(rowOf(rows, "config").status).to.equal("pass");
  });

  it("runs no check and plans nothing that reads the config until it has no problem and no placeholder", async function () {
    for (const config of [withKanon({ votingPeriod: "<pending: blocks>" }), { ...base(), pauser: "0x123" }]) {
      expect((await preflight(target(config), "deploy")).map((r) => r.check)).to.deep.equal(["config", "placeholders"]);
    }
    const planned: string[] = [];
    expect(await plan(target(withKanon({ votingPeriod: "<pending: blocks>" })), (line) => planned.push(line))).to.equal(false);
    expect(planned.filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim().split(/\s+/)[0])).to.deep.equal(["config", "placeholders"]);
    expect(planned.some((l) => l.startsWith("deploy plan for"))).to.equal(false);
    expect(planned[planned.length - 1]).to.equal("plan: fix the config first, the other checks and the deploy plan read its values");
  });

  it("refuses config values the contracts or the checks would refuse", function () {
    const lower = s[0].address.toLowerCase();
    const second = (change: Record<string, unknown>): Record<string, unknown> => {
      const c = base();
      const wyedu = (c.vdrs as Record<string, unknown>[])[0];
      return { ...c, vdrs: [wyedu, { ...wyedu, governanceOrgId: "0x9a09f1a51aba46b088d639dfb0ceb68d", name: "wyhealth", ...change }] };
    };
    const { keepDeployers: _dropped, ...missing } = base();
    const cases: [Record<string, unknown>, string][] = [
      [{ ...base(), deployKey: lower }, `deployKey must be in its checksummed form ${s[0].address} (cast to-check-sum-address prints it), got "${lower}"`],
      [{ ...base(), pauserOwners: [s[10].address.toUpperCase().replace("0X", "0x"), s[11].address] }, "pauserOwners[0] must be in its checksummed form"],
      [{ ...base(), deployKey: ZeroAddress }, `deployKey must be a non-zero address with a valid checksum, got "${ZeroAddress}"`],
      [{ ...base(), extra: 1 }, "extra is not a known field"],
      [missing, "keepDeployers is missing"],
      [withVdr({ governanceOrgId: "0x3f2504e04f8911d39a0c0305e82c3301" }), "vdrs[0].governanceOrgId must be a lowercase uuid v4"],
      [withVdr({ governanceDidKeys: Array(17).fill(BOARD_KEY) }), "vdrs[0].governanceDidKeys lists 17 keys, KanonDidRegistry takes at most 16"],
      [withVdr({ governanceDidKeys: ["0x02" + "00".repeat(32)] }), "vdrs[0].governanceDidKeys[0] is not a compressed secp256k1 public key"],
      [withVdr({ name: "kanon" }), 'vdrs[0].name must match ^[a-z][a-z0-9]{2,15}$ and not be one of org, user, kanon, did, schema, creddef, revreg, got "kanon"'],
      [withVdr({ endpoint: "http://governance.wyedu.example" }), 'vdrs[0].endpoint must be an https URL of at most 512 bytes, got "http://governance.wyedu.example"'],
      [withVdr({ graceSeconds: 61 }), "vdrs[0].graceSeconds must be a whole number from 0 to 60, got 61"],
      [second({ name: "wyedu" }), "vdrs has a name twice: wyedu, wyedu"],
      [second({ governanceOrgId: "0x3f2504e04f8941d39a0c0305e82c3301" }), "vdrs has a governanceOrgId twice"],
      [{ ...base(), pauserThreshold: 4 }, "pauserThreshold must be a whole number from 1 to 3, got 4"],
      [{ ...base(), production: true, devVerifier: false, pauserThreshold: 1 }, "pauserThreshold must be 2 or more on a production network"],
      [{ ...base(), pauserOwners: [s[10].address, s[10].address, s[11].address] }, `pauserOwners lists ${s[10].address} twice`],
      [{ ...base(), keepDeployers: [s[0].address] }, `keepDeployers lists ${s[0].address}, which is the deploy key`],
      [{ ...base(), removeAfterDeploy: [s[8].address], keepDeployers: [s[8].address] }, `keepDeployers lists ${s[8].address}, which removeAfterDeploy also lists`],
      [{ ...base(), verifierVkeyHash: "0x1234" }, 'verifierVkeyHash must be the 32-byte VKEY_HASH of the KNR-2 verifier, got "0x1234"'],
    ];
    for (const [config, problem] of cases) {
      const problems = loadNetworkConfig(configFile(config)).problems;
      expect(problems.some((p) => p.startsWith(problem)), `${problem} in ${JSON.stringify(problems)}`).to.equal(true);
    }
    expect(loadNetworkConfig(configFile(base())).problems).to.deep.equal([]);
  });

  it("has configs with no problem, whose only gaps are placeholders until the deploy commit fills them", async function () {
    // The deploy commit fills these (DEPLOY.md 3.5), so only a config that still has a placeholder is held to the template's values.
    for (const name of ["kanon-55055.json", "kanon-55056.json"]) {
      const loaded = loadNetworkConfig(join(TEMPLATES, name));
      expect(loaded.problems, name).to.deep.equal([]);
      if (loaded.placeholders.length === 0) continue;
      expect(loaded.placeholders.some((p) => p.startsWith("vdrs[0].metadataURI: <pending")), name).to.equal(true);
      expect(loaded.placeholders.some((p) => p.startsWith("vdrs[0].graceSeconds: <pending")), name).to.equal(true);
      expect(loaded.placeholders.some((p) => p.startsWith("pauserThreshold: <pending")), name).to.equal(true);
    }
    const prod = loadNetworkConfig(join(TEMPLATES, "kanon-55055.json"));
    expect([prod.config.network, prod.config.chainId, prod.config.production, prod.config.devVerifier]).to.deep.equal(["kanon-55055", 55055, true, false]);
    expect(prod.config.genesisHash).to.equal("0x8a536a66896e8b3b808df368d01f9c84963188b404e415c2580b00eda77b3f56");
    if (prod.placeholders.length > 0) {
      expect(prod.placeholders.some((p) => p.startsWith("verifierVkeyHash: <"))).to.equal(true);
      expect(prod.config.removeAfterDeploy).to.deep.equal(["0xFEB5f8f56f2BfA7299B309446BE7CE07C5F11849"]);
    }
    const dev = loadNetworkConfig(join(TEMPLATES, "kanon-55056.json"));
    if (dev.placeholders.length > 0) expect(dev.config.verifierVkeyHash).to.equal(DEV_VKEY_HASH);
  });

  it("plans, deploys and verifies a local config, prints the member steps, and refuses a second deploy", async function () {
    const t = target(base());
    const nonce = await s[0].getNonce();
    const planned: string[] = [];
    expect(await plan(t, (line) => planned.push(line))).to.equal(true);
    expect(await s[0].getNonce()).to.equal(nonce);
    expect(planned).to.include(`deploy plan for hardhat, from ${s[0].address}, the deploy writes it to ${t.deploymentPath}:`);
    expect(existsSync(t.deploymentPath)).to.equal(false);
    expect(planned.filter((l) => /^ {2}[ 0-9]{2} {2}/.test(l))).to.have.length(keysOf(t).length);

    const file = await deployNetwork(t, { log: quiet });
    expect(readDeployment(t.deploymentPath)).to.deep.equal(file);
    expect(file.status).to.equal("deployed");
    expect(Object.keys(file.contracts)).to.deep.equal(keysOf(t));
    for (const rec of Object.values(file.contracts)) expect([rec.txHash, rec.blockNumber]).to.not.include(undefined);
    expect([file.deployAllowlist, file.deployAllowlistHandover]).to.deep.equal([null, "none"]);
    expect(file.vdrs.wyedu.info).to.equal(file.contracts["vdr.wyedu.info"].address);
    expect(file.pauser).to.equal(PAUSER);
    expect(file.firstBlock).to.be.at.most(file.contracts.nrVerifier.plannedBlock);
    expect(file.firstBlockHash).to.equal((await ethers.provider.getBlock(file.firstBlock))?.hash);
    const proxies = ["kanon.resolver", ...["orgRegistry", "didRegistry", "schemaRegistry", "credDefRegistry", "revocationRegistry", "info"].map((k) => `vdr.wyedu.${k}`)];
    expect(Object.keys(file.implementations ?? {})).to.have.members(proxies);
    for (const key of proxies) {
      expect(file.implementations![key].address).to.equal(await implementationOf(file.contracts[key].address));
      expect(file.implementations![key].txHash).to.match(/^0x[0-9a-f]{64}$/);
    }
    expect(notPassing(await verifyNetwork(t))).to.deep.equal([]);
    expect(existsSync(`${t.deploymentPath}.lock`)).to.equal(false);

    const kanon = file.kanon!;
    const resolver = file.resolverRegistry!;
    const wyedu = file.vdrs.wyedu;
    let next = (await followUps(t, file)).join("\n");
    expect(next).to.include("Deploy allowlist: this chain has none");
    expect(next).to.include("each cast send needs a node that takes writes");
    expect(next).to.include(
      `KANON_VET_INFO=${wyedu.info} KANON_VET_KANON_TIMELOCK=${kanon.timelock} KANON_VET_PAUSER=${PAUSER} KANON_VET_RESOLVER=${resolver} ` +
        `KANON_VET_FROM_BLOCK=${file.firstBlock} npx hardhat run scripts/v2/verify-vdr.ts --network hardhat`,
    );
    const register = await registerVdrProposal(resolver, "wyedu", wyedu.info, "");
    const kanonGovernor = await governorOf(kanon.governor);
    const registerId = await kanonGovernor.hashProposal(register.targets, register.values, register.calldatas, ethers.id(withProposer(register.description, s[1].address)));
    expect(next).to.include(`# proposal ${registerId}, its state`);
    expect(next).to.include(`'castVote(uint256,uint8)' ${registerId} 1`);
    await proposeAndExecute(kanonGovernor, register.targets, register.values, register.calldatas, register.description, [s[1], s[2]]);

    const doc = {
      verificationMethods: [{ id: encodeBytes32String("board-1"), vmType: 1, publicKey: BOARD_KEY }],
      authentication: [],
      assertionMethod: [],
      keyAgreement: [],
      capabilityInvocation: [],
      capabilityDelegation: [],
      services: [],
    };
    const did = await governanceDidProposal("wyedu", wyedu.orgRegistry, wyedu.didRegistry, doc);
    const vdrGovernor = await governorOf(wyedu.governor);
    const didId = await vdrGovernor.hashProposal(did.targets, did.values, did.calldatas, ethers.id(withProposer(did.description, s[1].address)));
    next = (await followUps(t, file)).join("\n");
    expect(next).to.include("registerVdr: done.");
    expect(next).to.include(`# proposal ${didId}, its state`);
    await proposeAndExecute(vdrGovernor, did.targets, did.values, did.calldatas, did.description, [s[1], s[2]]);
    expect((await followUps(t, file)).join("\n")).to.include("governance org DID: registered, APPROVED.");
    const rows = await verifyNetwork(t);
    expect(notPassing(rows)).to.deep.equal([]);
    expect(rowOf(rows, "vdr wyedu (verify-vdr)").detail).to.equal("registered in the resolver");

    await expect(deployNetwork(t, { log: quiet })).to.be.rejectedWith("preflight failed, nothing was sent");
    expect(failing(await preflight(t, "deploy"))).to.deep.equal(["deployment file"]);
  });

  it("prints the governance org DID steps only once registerVdr is executed", async function () {
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    const register = await registerVdrProposal(file.resolverRegistry!, "wyedu", file.vdrs.wyedu.info, "");
    const governor = await governorOf(file.kanon!.governor);
    const didSteps = async (): Promise<string> => (await followUps(t, file)).filter((l) => l.includes(file.vdrs.wyedu.governor)).join("\n");
    const waiting = "governance org DID, a VDR proposal: printed once registerVdr is executed, run MODE=verify again then";
    expect((await followUps(t, file)).join("\n")).to.include(waiting);
    expect(await didSteps()).to.equal("");

    const description = withProposer(register.description, s[1].address);
    await governor.connect(s[1]).propose(register.targets, register.values, register.calldatas, description);
    await mine(2);
    await governor.connect(s[1]).castVote(await governor.hashProposal(register.targets, register.values, register.calldatas, ethers.id(description)), 1);
    await governor.connect(s[2]).castVote(await governor.hashProposal(register.targets, register.values, register.calldatas, ethers.id(description)), 1);
    await mine(6);
    await governor.queue(register.targets, register.values, register.calldatas, ethers.id(description));
    expect(await didSteps()).to.equal("");
    expect((await followUps(t, file)).join("\n")).to.include(waiting);

    await ethers.provider.send("evm_increaseTime", [61]);
    await governor.execute(register.targets, register.values, register.calldatas, ethers.id(description));
    expect(await didSteps()).to.include("'propose(address[],uint256[],bytes[],string)'");
    expect((await followUps(t, file)).join("\n")).to.not.include(waiting);
  });

  it("holds back every member step while a verify row is FAIL", async function () {
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    const lines: string[] = [];
    expect(await run("verify", t, (l) => lines.push(l))).to.equal(true);
    expect(lines.join("\n")).to.include("'castVote(uint256,uint8)'");

    const resolver = await ethers.getContractAt("KanonResolverRegistry", file.resolverRegistry!);
    await impersonate(file.kanon!.timelock, async (timelock) => resolver.connect(timelock).grantRole(await resolver.PAUSER_ROLE(), s[6].address));
    lines.length = 0;
    expect(await run("verify", t, (l) => lines.push(l))).to.equal(false);
    expect(lines.join("\n")).to.not.include("cast send");
    expect(lines.join("\n")).to.include("FAIL");
    expect(lines[lines.length - 1]).to.match(/^No member steps while a row is FAIL \(PENDING is fine\)/);
  });

  it("prints only the steps left of a proposal on chain, and a new proposer for one that failed", async function () {
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    const register = await registerVdrProposal(file.resolverRegistry!, "wyedu", file.vdrs.wyedu.info, "");
    const governor = await governorOf(file.kanon!.governor);
    const send = (who: string, fn: string): string => `--account <keystore of ${who}> ${file.kanon!.governor} '${fn}`;
    const registerSteps = async (): Promise<string> => {
      const lines = await followUps(t, file);
      return lines.slice(lines.indexOf("VDR wyedu:"), lines.findIndex((l) => l.startsWith("  governance org DID"))).join("\n");
    };
    const first = withProposer(register.description, s[1].address);
    const firstId = await governor.hashProposal(register.targets, register.values, register.calldatas, ethers.id(first));

    await governor.connect(s[1]).propose(register.targets, register.values, register.calldatas, first);
    let steps = await registerSteps();
    expect(steps).to.include(`# proposal ${firstId} is already on chain, its state was 0 (Pending)`);
    expect(steps).to.not.include("'propose(");
    expect(steps).to.include(`${send(s[1].address, "castVote(uint256,uint8)")}' ${firstId} 1`);

    await mine(2);
    await governor.connect(s[1]).castVote(firstId, 1);
    steps = await registerSteps();
    expect(steps).to.include("its state was 1 (Active)");
    expect(steps).to.not.include(send(s[1].address, "castVote"));
    expect(steps).to.include(`${send(s[2].address, "castVote(uint256,uint8)")}' ${firstId} 1`);

    await mine(6);
    expect(await governor.state(firstId)).to.equal(3n);
    const second = withProposer(register.description, s[2].address);
    const secondId = await governor.hashProposal(register.targets, register.values, register.calldatas, ethers.id(second));
    steps = await registerSteps();
    expect(steps).to.include(`${send(s[2].address, "propose(address[],uint256[],bytes[],string)")}`);
    expect(steps).to.include(`'${second}'`);
    expect(steps).to.include(`# proposal ${secondId}, its state`);
    expect(steps).to.not.include(String(firstId));

    await governor.connect(s[2]).propose(register.targets, register.values, register.calldatas, second);
    await mine(2);
    await governor.connect(s[1]).castVote(secondId, 1);
    await governor.connect(s[2]).castVote(secondId, 1);
    await mine(6);
    steps = await registerSteps();
    expect(steps).to.include("its state was 4 (Succeeded)");
    expect(steps).to.not.include("castVote");
    expect(steps).to.include("'queue(");

    await governor.queue(register.targets, register.values, register.calldatas, ethers.id(second));
    steps = await registerSteps();
    expect(steps).to.include("its state was 5 (Queued)");
    expect(steps).to.not.include("'queue(");
    expect(steps).to.include("'execute(");
  });

  it("takes the block time from the blocks after block 0, and prints none before block 2", async function () {
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    const provider = ethers.provider;
    const getBlock = provider.getBlock.bind(provider);
    // a fresh local chain: block 0 has the genesis file's timestamp 0, then a block every 2 s
    const printed = async (head: number): Promise<string> => {
      provider.getBlock = async (tag: BlockTag): Promise<Block | null> => {
        const n = tag === "latest" ? head : Number(tag);
        return { number: n, timestamp: n === 0 ? 0 : 1_800_000_000 + 2 * n } as Block;
      };
      try {
        return (await followUps(t, file)).join("\n");
      } finally {
        provider.getBlock = getBlock;
      }
    };
    for (const head of [2, 57, 100, 112]) {
      const next = await printed(head);
      expect(next, `head ${head}`).to.include("Blocks come every 2.0 s.");
      expect(next, `head ${head}`).to.include("2 block(s) after the proposal, about 4 s. 2 members vote FOR:");
      expect(next, `head ${head}`).to.include("5 block(s) later, about 10 s. Anyone can:");
    }
    for (const head of [0, 1]) {
      const next = await printed(head);
      expect(next, `head ${head}`).to.include("Next steps (docs/v2/DEPLOY.md). The block time is not known yet. Replace each");
      expect(next, `head ${head}`).to.include("2 block(s) after the proposal. 2 members vote FOR:");
      expect(next, `head ${head}`).to.include("5 block(s) later. Anyone can:");
      expect(next, `head ${head}`).to.not.match(/Blocks come every|, about /);
    }
  });

  it("deploys two VDRs, the second on the implementations of the first", async function () {
    const c = base();
    const wyedu = (c.vdrs as Record<string, unknown>[])[0];
    c.vdrs = [wyedu, { ...wyedu, name: "wyhealth", governanceOrgId: "0x9a09f1a51aba46b088d639dfb0ceb68d", governanceOrgName: "Wyoming Health Governance" }];
    const t = target(c);
    const file = await deployNetwork(t, { log: quiet });
    expect(Object.keys(file.contracts)).to.deep.equal(keysOf(t));
    expect(Object.keys(file.vdrs)).to.deep.equal(["wyedu", "wyhealth"]);
    for (const key of ["orgRegistry", "didRegistry", "schemaRegistry", "credDefRegistry", "revocationRegistry", "info"] as const) {
      expect(file.vdrs.wyhealth[key]).to.not.equal(file.vdrs.wyedu[key]);
      expect(await implementationOf(file.vdrs.wyhealth[key])).to.equal(await implementationOf(file.vdrs.wyedu[key]));
    }
    expect(notPassing(await verifyNetwork(t))).to.deep.equal([]);
  });

  it("resumes after interruptions and deploys no contract twice", async function () {
    const t = target(base());
    const startBlock = await ethers.provider.getBlockNumber();

    await expect(deployNetwork(t, stopAt("kanon.membership", "planned"))).to.be.rejectedWith("stopped at kanon.membership planned");
    const membership = readDeployment(t.deploymentPath).contracts["kanon.membership"];
    expect(membership.txHash).to.equal(undefined);
    expect(failing(await preflight(t, "deploy"))).to.deep.equal([]);

    // the resolver proxy tx is mined, its receipt never recorded
    await expect(deployNetwork(t, stopAt("kanon.resolver", "sent"))).to.be.rejectedWith("stopped at kanon.resolver sent");
    let f = readDeployment(t.deploymentPath);
    expect(f.contracts["kanon.membership"].address).to.equal(membership.address);
    expect(f.contracts["kanon.resolver"].blockNumber).to.equal(undefined);

    let seen: string[] = [];
    await expect(deployNetwork(t, stopAt("vdr.wyedu.orgRegistry", "sent", seen))).to.be.rejectedWith("stopped at vdr.wyedu.orgRegistry sent");
    expect(seen[0]).to.equal("kanon.resolver confirmed");
    // as if the run died before it wrote the tx hash
    f = readDeployment(t.deploymentPath);
    delete f.contracts["vdr.wyedu.orgRegistry"].txHash;
    writeFileSync(t.deploymentPath, JSON.stringify(f, null, 2));

    // a proxy planned and never sent, after its implementation went out
    seen = [];
    await expect(deployNetwork(t, stopAt("vdr.wyedu.didRegistry", "planned", seen))).to.be.rejectedWith("stopped at vdr.wyedu.didRegistry planned");
    expect(seen[0]).to.equal("vdr.wyedu.orgRegistry adopted");
    const planned = readDeployment(t.deploymentPath).contracts["vdr.wyedu.didRegistry"];

    // stopped after the last contract, before the file says deployed
    seen = [];
    await expect(deployNetwork(t, stopAt("vdr.wyedu.info", "confirmed", seen))).to.be.rejectedWith("stopped at vdr.wyedu.info confirmed");
    expect(seen.slice(0, 2)).to.deep.equal(["vdr.wyedu.didRegistry dropped", "vdr.wyedu.didRegistry planned"]);
    f = readDeployment(t.deploymentPath);
    expect(f.status).to.equal("deploying");
    expect(f.contracts["vdr.wyedu.didRegistry"].nonce).to.equal(planned.nonce);

    seen = [];
    const done = await deployNetwork(t, { log: quiet, onRecord: (k, stage) => seen.push(`${k} ${stage}`) });
    expect(seen).to.deep.equal([]);
    expect(done.status).to.equal("deployed");
    expect(Object.keys(done.contracts)).to.deep.equal(keysOf(t));

    const recorded = new Set(Object.values(done.contracts).map((r) => r.address));
    const implementations = new Set<string>();
    for (const a of recorded) {
      const impl = await implementationOf(a);
      if (impl !== null) implementations.add(impl);
    }
    // OpenZeppelin reuses implementations an earlier test deployed, so only the recorded contracts have a fixed count
    let recordedCreates = 0;
    for (let n = startBlock + 1; n <= (await ethers.provider.getBlockNumber()); n++) {
      for (const tx of (await ethers.provider.getBlock(n, true))?.prefetchedTransactions ?? []) {
        if (tx.from !== s[0].address) continue;
        const created = (await tx.wait())?.contractAddress ?? "none";
        expect(recorded.has(created) || implementations.has(created), `nonce ${tx.nonce} created ${created}, which the deploy does not use`).to.equal(true);
        if (recorded.has(created)) recordedCreates++;
      }
    }
    expect(recordedCreates).to.equal(recorded.size);
    expect(notPassing(await verifyNetwork(t))).to.deep.equal([]);
  });

  it("checks every finished record on chain before a resume builds on it", async function () {
    const t = target(base());
    await expect(deployNetwork(t, stopAt("kanon.resolver", "planned"))).to.be.rejectedWith("stopped at kanon.resolver planned");
    const f = readDeployment(t.deploymentPath);
    const verifier = f.contracts.nrVerifier;
    const problems = async (file: object): Promise<string[]> => {
      writeFileSync(t.deploymentPath, JSON.stringify(file));
      return rowOf(await preflight(t, "deploy"), "deployment file").problems;
    };

    expect(await problems({ ...f, contracts: { ...f.contracts, "kanon.poseidonT4": verifier } })).to.deep.equal([
      `kanon.poseidonT4: ${verifier.address} is not the PoseidonT4 build`,
    ]);
    const other = getAddress("0x00000000000000000000000000000000000000aa");
    expect(await problems({ ...f, contracts: { ...f.contracts, nrVerifier: { ...verifier, address: other } } })).to.deep.equal([
      `nrVerifier: ${other} is not what nonce ${verifier.nonce} of the deploy key creates`,
    ]);
    expect(await problems({ ...f, contracts: { ...f.contracts, nrVerifier: { ...verifier, blockNumber: verifier.blockNumber! + 1 } } })).to.deep.equal([
      `nrVerifier: tx ${verifier.txHash} is not a create of ${verifier.address} by the deploy key in block ${verifier.blockNumber! + 1}`,
    ]);
    const firstBlockHash = (await ethers.provider.getBlock(f.firstBlock))?.hash;
    expect(await problems({ ...f, firstBlockHash: "0x" + "44".repeat(32) })).to.deep.equal([
      `block ${f.firstBlock} is ${firstBlockHash} on this chain, the file says 0x${"44".repeat(32)}`,
    ]);
    expect(await problems({ ...f, contracts: { ...f.contracts, "vdr.other.info": verifier } })).to.deep.equal([
      "it records vdr.other.info, which this config does not deploy",
    ]);
    await expect(deployNetwork(t, { log: quiet })).to.be.rejectedWith("preflight failed, nothing was sent");

    writeFileSync(t.deploymentPath, JSON.stringify(f));
    expect((await deployNetwork(t, { log: quiet })).status).to.equal("deployed");
  });

  it("sends again a proxy tx the node no longer knows, at the nonce it planned", async function () {
    const t = target(base());
    await expect(deployNetwork(t, stopAt("kanon.resolver", "planned"))).to.be.rejectedWith("stopped at kanon.resolver planned");
    const f = readDeployment(t.deploymentPath);
    const planned = f.contracts["kanon.resolver"];
    // as if the tx went out and the pool dropped it
    f.contracts["kanon.resolver"] = { ...planned, txHash: "0x" + "ab".repeat(32) };
    writeFileSync(t.deploymentPath, JSON.stringify(f));
    const seen: string[] = [];
    const done = await deployNetwork(t, { log: quiet, onRecord: (k, stage) => seen.push(`${k} ${stage}`) });
    expect(seen.slice(0, 2)).to.deep.equal(["kanon.resolver dropped", "kanon.resolver planned"]);
    expect(done.contracts["kanon.resolver"].nonce).to.equal(planned.nonce);
    expect(done.contracts["kanon.resolver"].address).to.equal(planned.address);
    expect(notPassing(await verifyNetwork(t))).to.deep.equal([]);
  });

  it("refuses an implementation from the OpenZeppelin manifest that is not this checkout's build", async function () {
    const file = await deployNetwork(target(base()), { log: quiet });
    const impl = file.implementations!["kanon.resolver"].address;
    await setCode(impl, await ethers.provider.getCode(file.nrVerifier!));
    await expect(deployNetwork(target(base()), { log: quiet })).to.be.rejectedWith(
      `the KanonResolverRegistry implementation ${impl} from the OpenZeppelin manifest is not this checkout's build, check .openzeppelin`,
    );
  });

  it("refuses a second deploy on the same file while the first runs", async function () {
    const t = target(base());
    const lock = `${t.deploymentPath}.lock`;
    writeFileSync(lock, String(process.pid));
    await expect(deployNetwork(t, { log: quiet })).to.be.rejectedWith(`process ${process.pid} is deploying with ${t.deploymentPath}`);
    expect(existsSync(t.deploymentPath)).to.equal(false);
    // left behind by a run that died
    writeFileSync(lock, "999999999");
    expect((await deployNetwork(t, { log: quiet })).status).to.equal("deployed");
    expect(existsSync(lock)).to.equal(false);
  });

  it("refuses to resume a stopped deploy with a changed config", async function () {
    const t = target(base());
    await expect(deployNetwork(t, stopAt("kanon.governor", "confirmed"))).to.be.rejectedWith("stopped at kanon.governor confirmed");
    const changed = { ...target(withKanon({ votingPeriod: 6 })), deploymentPath: t.deploymentPath };
    const rows = await preflight(changed, "deploy");
    expect(failing(rows)).to.deep.equal(["deployment file"]);
    expect(rowOf(rows, "deployment file").detail).to.match(/holds a deploy of another config/);
  });

  it("verifies from the deploy's first block, and fails when the file names a later one", async function () {
    await mine(300);
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    const provider = ethers.provider;
    const getLogs = provider.getLogs.bind(provider);
    const starts: number[] = [];
    provider.getLogs = async (filter: Filter | FilterByBlockHash): Promise<Log[]> => {
      if ("fromBlock" in filter) starts.push(Number(filter.fromBlock));
      return getLogs(filter);
    };
    try {
      expect(notPassing(await verifyNetwork(t))).to.deep.equal([]);
    } finally {
      provider.getLogs = getLogs;
    }
    expect(file.firstBlock).to.be.at.least(300);
    expect(starts.length).to.be.greaterThan(0);
    expect(starts.filter((from) => from < file.firstBlock)).to.deep.equal([]);

    writeFileSync(t.deploymentPath, JSON.stringify({ ...file, firstBlock: file.contracts["vdr.wyedu.info"].blockNumber }, null, 2));
    expect(failing(await verifyNetwork(t))).to.include.members(["chain", "kanon root (verify-kanon)", "vdr wyedu (verify-vdr)", "kanon matches the config"]);
  });

  it("fails verify when the deployment file and the chain disagree, or the resolver lists the VDR at another info", async function () {
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    const wyedu = file.vdrs.wyedu;
    writeFileSync(t.deploymentPath, JSON.stringify({ ...file, vdrs: { wyedu: { ...wyedu, didRegistry: wyedu.schemaRegistry } } }));
    let rows = await verifyNetwork(t);
    expect(failing(rows)).to.deep.equal(["wiring"]);
    expect(rowOf(rows, "wiring").problems).to.deep.equal([
      `vdr wyedu registries().didRegistry of its info is ${wyedu.didRegistry} on chain, the deployment file says ${wyedu.schemaRegistry}`,
    ]);
    writeFileSync(t.deploymentPath, JSON.stringify(file));

    const kanon = {
      membership: await ethers.getContractAt("KanonMembership", file.kanon!.membership),
      timelock: await ethers.getContractAt("KanonTimelockV2", file.kanon!.timelock),
      governor: await governorOf(file.kanon!.governor),
      resolver: await ethers.getContractAt("KanonResolverRegistry", file.resolverRegistry!),
      hasher: await ethers.getContractAt("IPoseidonT4", file.poseidonT4!),
      deployAllowlistHandover: "none",
    } as unknown as KanonDeployment;
    const members = [s[1].address, s[2].address, s[3].address];
    const other = await deployVdr({
      kanon,
      name: "wyedu",
      governanceOrgId: "0x9a09f1a51aba46b088d639dfb0ceb68d",
      governanceOrgName: "Another",
      endpoint: "https://another.example",
      members,
      pauser: PAUSER,
      verifier: file.nrVerifier!,
      votingDelay: 1,
      votingPeriod: 5,
      quorumPercent: 51,
      timelockDelay: 60,
    });
    await registerVdrViaKanon(kanon, other, "", [s[1], s[2]]);
    rows = await verifyNetwork(t);
    expect(rowOf(rows, "vdr wyedu (verify-vdr)").status).to.equal("pass");
    expect(rowOf(rows, "wiring").problems).to.deep.equal([
      `the resolver lists VDR wyedu at ${await other.info.getAddress()}, not at this deploy's info ${wyedu.info}, so registerVdr for it can never pass`,
    ]);
  });

  it("fails verify on a verifier that is not the configured key", async function () {
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    const other = "0x" + "55".repeat(32);
    const mock = await deployMockVerifier(other, true);
    await setCode(file.nrVerifier!, await ethers.provider.getCode(await mock.getAddress()));
    const rows = await verifyNetwork(t);
    expect(rowOf(rows, "verifier").detail).to.equal(`${file.nrVerifier} has VKEY_HASH ${other}, the config's verifierVkeyHash is ${DEV_VKEY_HASH}`);
    expect(rowOf(rows, "vdr wyedu (verify-vdr)").problems.some((p) => p.includes("is not the audited"))).to.equal(true);
  });

  it("prints commands that run on $RPC and name a deployment file outside deployments/v2", function () {
    const t = target({ ...base(), network: "kanon-55056" });
    const command = "MODE=verify npx hardhat run scripts/v2/deploy-network.ts --network kanon-55056";
    expect(verifyCommand(t)).to.equal(`KANON_55056_RPC_URL="$RPC" KANON_NETWORK_CONFIG=${t.configFile} KANON_DEPLOYMENT_FILE=${t.deploymentPath} ${command}`);
    expect(verifyCommand({ ...t, deploymentPath: defaultDeploymentPath("kanon-55056") })).to.equal(
      `KANON_55056_RPC_URL="$RPC" KANON_NETWORK_CONFIG=${t.configFile} ${command}`,
    );
  });

  it("needs the genesis allowlist on real chains other than 55056, and reads KANON_VET_FROM_BLOCK", function () {
    expect(requiresDeployAllowlist("real", 55055n)).to.equal(true);
    expect(requiresDeployAllowlist("real", 1947n)).to.equal(true);
    expect(requiresDeployAllowlist("real", 55056n)).to.equal(false);
    expect(requiresDeployAllowlist("dev", 31337n)).to.equal(false);
    const saved = process.env.KANON_VET_FROM_BLOCK;
    try {
      delete process.env.KANON_VET_FROM_BLOCK;
      expect(vetFromBlock()).to.equal(0);
      process.env.KANON_VET_FROM_BLOCK = "2600123";
      expect(vetFromBlock()).to.equal(2600123);
      for (const bad of ["-1", "0x10", "12a", "007"]) {
        process.env.KANON_VET_FROM_BLOCK = bad;
        expect(() => vetFromBlock()).to.throw("KANON_VET_FROM_BLOCK must be a block number");
      }
    } finally {
      if (saved === undefined) delete process.env.KANON_VET_FROM_BLOCK;
      else process.env.KANON_VET_FROM_BLOCK = saved;
    }
  });

  it("keeps deploy-local.ts off the networks deploy/v2/networks pins", function () {
    const prod = "0x8a536a66896e8b3b808df368d01f9c84963188b404e415c2580b00eda77b3f56";
    expect(realNetworkProblem("kanon-55056", genesis)).to.equal("kanon-55056 is a real network, deploy there with scripts/v2/deploy-network.ts (docs/v2/DEPLOY.md)");
    expect(realNetworkProblem("besu-dev-local", prod.toUpperCase().replace("0X", "0x"))).to.equal(
      `block 0 of this chain is ${prod.toUpperCase().replace("0X", "0x")}, which kanon-55055.json pins for a real network. Deploy there with scripts/v2/deploy-network.ts`,
    );
    expect(realNetworkProblem("besu-dev-local", genesis)).to.equal(null);
    expect(realNetworkProblem("hardhat", genesis)).to.equal(null);
  });

  it("leaves the v1 allowlist to its owner, and prints the handover only after a practice proposal", async function () {
    const owner = s[7];
    const existing = s[8];
    await setCode(DEPLOY_ALLOWLIST_ADDRESS, v1.runtime);
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, 0, zeroPadValue(owner.address, 32));
    const allowlist = await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS);
    await allowlist.connect(owner).addDeployer(existing.address);
    const t = target({ ...base(), removeAfterDeploy: [existing.address] });

    let rows = await preflight(t, "plan");
    expect(failing(rows)).to.deep.equal(["deploy permission"]);
    expect(rowOf(rows, "deploy permission").detail).to.equal(
      `${s[0].address} is not on the allowlist, its owner ${owner.address} has to addDeployer(${s[0].address}) first`,
    );
    expect(rowOf(rows, "Cancun").status).to.equal("pending");
    await allowlist.connect(owner).addDeployer(s[0].address);
    expect(rowOf(await preflight(t, "plan"), "Cancun").status).to.equal("pass");

    const file = await deployNetwork(t, { log: quiet });
    expect([file.deployAllowlist, file.deployAllowlistHandover, file.deployAllowlistOwner]).to.deep.equal([DEPLOY_ALLOWLIST_ADDRESS, "pending", owner.address]);
    expect(await allowlist.owner()).to.equal(owner.address);
    expect(notPassing(await verifyNetwork(t))).to.deep.equal([["deploy allowlist (verify-allowlist)", "pending"]]);
    const timelock = file.kanon!.timelock;
    const governor = await governorOf(file.kanon!.governor);
    const handover = `--account <keystore of ${owner.address}> ${DEPLOY_ALLOWLIST_ADDRESS} 'transferOwnership(address)' ${timelock}`;
    const practice = await practiceProposal(timelock);
    const practiceId = await governor.hashProposal(practice.targets, practice.values, practice.calldatas, ethers.id(withProposer(practice.description, s[1].address)));
    let next = (await followUps(t, file)).join("\n");
    expect(next).to.include("v1 allowlist handover (docs/v2/OPERATIONS.md section 8");
    expect(next).to.include(`# proposal ${practiceId}, its state`);
    expect(next).to.include("4. The v1 owner's handover is printed once the practice proposal is Executed.");
    expect(next).to.not.include("transferOwnership");
    expect(next).to.include("registerVdr, a Kanon proposal: printed after handover step 4");
    expect(next).to.include(`6. After step 4, a Kanon proposal removes ${s[0].address}, ${existing.address}. It is printed then.`);
    expect(next).to.not.include("KANON_ALLOWLIST_ADDRESSES");
    expect(next).to.include(`KANON_NETWORK_CONFIG=${t.configFile} KANON_DEPLOYMENT_FILE=${t.deploymentPath} MODE=verify`);

    await proposeAndExecute(governor, practice.targets, practice.values, practice.calldatas, practice.description, [s[1], s[2]]);
    expect(notPassing(await verifyNetwork(t))).to.deep.equal([["deploy allowlist (verify-allowlist)", "pending"]]);
    next = (await followUps(t, file)).join("\n");
    expect(next).to.include("The practice proposal is done");
    expect(next).to.include(handover);

    await allowlist.connect(owner).transferOwnership(timelock);
    next = (await followUps(t, file)).join("\n");
    expect(next).to.include("3 and 4. done");
    expect(next).to.include("registerVdr, a Kanon proposal. Each member checks the stack before voting");
    expect(next).to.include(`KANON_ALLOWLIST_ACTION=remove KANON_ALLOWLIST_ADDRESSES=${s[0].address},${existing.address}.`);
    const remove = await buildAllowlistProposal("remove", [s[0].address, existing.address]);
    const removeDescription = withProposer(remove.description, s[1].address);
    const removeId = await governor.hashProposal(remove.targets, remove.values, remove.calldatas, ethers.id(removeDescription));
    expect(next).to.include(`--account <keystore of ${s[1].address}> ${file.kanon!.governor} 'propose(address[],uint256[],bytes[],string)'`);
    expect(next).to.include(`'${removeDescription}'`);
    expect(next).to.include(`# proposal ${removeId}, its state`);
    await proposeAndExecute(governor, remove.targets, remove.values, remove.calldatas, remove.description, [s[1], s[2]]);

    expect(notPassing(await verifyNetwork(t))).to.deep.equal([]);
    next = (await followUps(t, file)).join("\n");
    expect(next).to.include(`6. done: ${s[0].address}, ${existing.address} can no longer deploy.`);
  });

  it("fails verify on a deployer the config does not expect, and passes one keepDeployers lists", async function () {
    const owner = s[7];
    await setCode(DEPLOY_ALLOWLIST_ADDRESS, v1.runtime);
    await setStorageAt(DEPLOY_ALLOWLIST_ADDRESS, 0, zeroPadValue(owner.address, 32));
    const allowlist = await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS);
    await allowlist.connect(owner).addDeployer(s[0].address);
    const t = target({ ...base(), keepDeployers: [s[16].address] });
    const file = await deployNetwork(t, { log: quiet });
    await allowlist.connect(owner).addDeployer(s[17].address);
    let row = rowOf(await verifyNetwork(t), "deploy allowlist (verify-allowlist)");
    expect(row.problems).to.deep.equal([
      `${DEPLOY_ALLOWLIST_ADDRESS} lists ${s[17].address}, which is neither the deploy key nor in removeAfterDeploy or keepDeployers`,
    ]);
    expect((await followUps(t, file)).join("\n")).to.include(`6. Held back: ${s[17].address} can deploy, but the config lists it nowhere.`);
    await allowlist.connect(owner).removeDeployer(s[17].address);
    await allowlist.connect(owner).addDeployer(s[16].address);
    row = rowOf(await verifyNetwork(t), "deploy allowlist (verify-allowlist)");
    expect(row.status).to.equal("pending");
  });

  it("hands a v2 genesis allowlist to the Kanon timelock during the deploy", async function () {
    await predeploy(s[0].address, [s[0].address]);
    const t = target(base());
    const file = await deployNetwork(t, { log: quiet });
    expect(file.deployAllowlistHandover).to.equal("done");
    expect(await (await ethers.getContractAt("KanonDeployAllowlist", DEPLOY_ALLOWLIST_ADDRESS)).owner()).to.equal(file.kanon!.timelock);
    expect(notPassing(await verifyNetwork(t))).to.deep.equal([]);
  });
});
