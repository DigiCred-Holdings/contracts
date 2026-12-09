import hre, { ethers } from "hardhat";
import { ZeroAddress, getAddress, keccak256 } from "ethers";
import { DEPLOY_ALLOWLIST_ADDRESS, V1_ALLOWLIST_CODE_HASH, runsV1Allowlist } from "./lib";

const IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const ALLOWLIST_FQN = "contracts/v2/permissioning/KanonDeployAllowlist.sol:KanonDeployAllowlist";
const PROXY_FQN = "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol:ERC1967Proxy";

export interface AllowlistReport {
  problems: string[];
  deployers: string[];
  owner: string;
}

export async function vetAllowlist(kanonTimelock: string, allowlist: string = DEPLOY_ALLOWLIST_ADDRESS): Promise<AllowlistReport> {
  const problems: string[] = [];
  const proxyCode = await ethers.provider.getCode(allowlist);
  if (proxyCode === "0x") return { problems: [`no code at ${allowlist}`], deployers: [], owner: ZeroAddress };
  // 55055 keeps the v1 AccountPermissions from its genesis: a plain contract, checked by its exact code instead
  if (keccak256(proxyCode) !== V1_ALLOWLIST_CODE_HASH) {
    if (proxyCode.toLowerCase() !== (await builtRuntime(PROXY_FQN)).toLowerCase()) {
      problems.push(`${allowlist}: proxy runtime is not the stock ${PROXY_FQN} build`);
    }

    const slot = await ethers.provider.getStorage(allowlist, IMPLEMENTATION_SLOT);
    const impl = getAddress("0x" + slot.slice(26));
    if (BigInt(slot) === 0n) {
      problems.push(`${allowlist}: not an ERC-1967 proxy`);
    } else {
      if ((await ethers.provider.getCode(impl)).toLowerCase() !== (await builtRuntime(ALLOWLIST_FQN)).toLowerCase()) {
        problems.push(`${allowlist}: implementation ${impl} is not the audited ${ALLOWLIST_FQN} build`);
      }
    }
  }

  const contract = await ethers.getContractAt("KanonDeployAllowlist", allowlist);
  const owner = getAddress(await contract.owner());
  if (owner !== getAddress(kanonTimelock)) problems.push(`${allowlist}: owner is ${owner}, expected the Kanon timelock ${kanonTimelock}`);
  const deployers = (await contract.getAllDeployers()).map((a) => getAddress(a));
  for (const d of deployers) {
    if (!(await contract.canDeploy(d))) problems.push(`${allowlist}: ${d} is listed but canDeploy is false`);
  }
  return { problems, deployers, owner };
}

async function builtRuntime(fqn: string): Promise<string> {
  const buildInfo = await hre.artifacts.getBuildInfo(fqn);
  if (buildInfo === undefined) throw new Error(`no build info for ${fqn}, run npx hardhat compile`);
  const [source, name] = fqn.split(":");
  return "0x" + buildInfo.output.contracts[source][name].evm.deployedBytecode.object;
}

async function main(): Promise<void> {
  const timelock = process.env.KANON_VET_KANON_TIMELOCK;
  if (timelock === undefined || timelock === "") throw new Error("set KANON_VET_KANON_TIMELOCK");
  const { problems, deployers, owner } = await vetAllowlist(timelock);
  const v1 = await runsV1Allowlist();
  if (v1) console.log(`${DEPLOY_ALLOWLIST_ADDRESS} runs the v1 AccountPermissions (code hash ${V1_ALLOWLIST_CODE_HASH}), no proxy checks`);
  console.log(`owner ${owner}`);
  for (const d of deployers) console.log(`deployer ${d}`);
  for (const problem of problems) console.log(`FAIL ${problem}`);
  if (problems.length > 0) process.exitCode = 1;
  else console.log(`ok: the deploy allowlist runs ${v1 ? "the v1 AccountPermissions" : "the audited build"} and is owned by the Kanon timelock`);
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
