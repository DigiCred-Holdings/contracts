import { ethers } from "hardhat";
import { ZeroAddress, getAddress, isAddress } from "ethers";
import { DEPLOY_ALLOWLIST_ADDRESS, runsV1Allowlist, withProposer } from "./lib";

export type AllowlistAction = "add" | "remove" | "upgrade" | "transfer-owner";

export interface AllowlistProposal {
  targets: string[];
  values: bigint[];
  calldatas: string[];
  description: string;
}

/** What a new owner is, for the description. A timelock answers getMinDelay(). */
async function describeOwner(owner: string): Promise<string> {
  if ((await ethers.provider.getCode(owner)) === "0x") return "an account with no code";
  const delay = await (await ethers.getContractAt("KanonTimelockV2", owner)).getMinDelay().catch(() => null);
  return delay === null ? "a contract that is not a timelock" : `a timelock with a ${delay} s delay`;
}

/**
 * For "add" and "remove" `subjects` are deployer addresses. For "upgrade" it is the one new implementation, and for
 * "transfer-owner" the one new owner. The transfer is one step, so a mistyped owner loses the allowlist for good:
 * an owner with no code needs `allowEoaOwner`.
 */
export async function buildAllowlistProposal(
  action: AllowlistAction,
  subjects: string[],
  allowlist: string = DEPLOY_ALLOWLIST_ADDRESS,
  allowEoaOwner = false,
): Promise<AllowlistProposal> {
  if (subjects.length === 0) throw new Error("no addresses given");
  for (const a of subjects) if (!isAddress(a)) throw new Error(`not an address: ${a}`);
  const addresses = subjects.map((a) => getAddress(a));
  if (new Set(addresses).size !== addresses.length) throw new Error("duplicate address");
  const iface = (await ethers.getContractFactory("KanonDeployAllowlist")).interface;

  let calldatas: string[];
  let description: string;
  if (action === "upgrade") {
    if (addresses.length !== 1) throw new Error("upgrade takes exactly one implementation address");
    if (await runsV1Allowlist(allowlist)) throw new Error(`${allowlist} runs the v1 AccountPermissions, which has no upgradeToAndCall`);
    const code = await ethers.provider.getCode(addresses[0]);
    if (code === "0x") throw new Error(`no code at implementation ${addresses[0]}`);
    calldatas = [iface.encodeFunctionData("upgradeToAndCall", [addresses[0], "0x"])];
    description = `Upgrade the deploy allowlist to ${addresses[0]}`;
  } else if (action === "transfer-owner") {
    if (addresses.length !== 1) throw new Error("transfer-owner takes exactly one new owner address");
    if (addresses[0] === ZeroAddress) throw new Error("transfer-owner refuses the zero address");
    if (addresses[0] === getAddress(allowlist)) throw new Error("transfer-owner refuses the allowlist itself");
    if (!allowEoaOwner && (await ethers.provider.getCode(addresses[0])) === "0x") {
      throw new Error(`no code at ${addresses[0]}, set KANON_ALLOWLIST_ALLOW_EOA=1 to hand the allowlist to an externally owned account`);
    }
    calldatas = [iface.encodeFunctionData("transferOwnership", [addresses[0]])];
    description = `Transfer deploy allowlist ownership to ${addresses[0]} (${await describeOwner(addresses[0])})`;
  } else {
    const fn = action === "add" ? "addDeployer" : "removeDeployer";
    calldatas = addresses.map((a) => iface.encodeFunctionData(fn, [a]));
    description = `${action === "add" ? "Add" : "Remove"} contract deployers: ${addresses.join(", ")}`;
  }
  return { targets: calldatas.map(() => allowlist), values: calldatas.map(() => 0n), calldatas, description };
}

async function main(): Promise<void> {
  const action = process.env.KANON_ALLOWLIST_ACTION as AllowlistAction | undefined;
  const subjects = (process.env.KANON_ALLOWLIST_ADDRESSES ?? "").split(",").map((a) => a.trim()).filter((a) => a !== "");
  if (action !== "add" && action !== "remove" && action !== "upgrade" && action !== "transfer-owner") {
    throw new Error(
      "set KANON_ALLOWLIST_ACTION to add, remove, upgrade or transfer-owner, and KANON_ALLOWLIST_ADDRESSES to a comma list",
    );
  }
  const proposal = await buildAllowlistProposal(action, subjects, DEPLOY_ALLOWLIST_ADDRESS, process.env.KANON_ALLOWLIST_ALLOW_EOA === "1");
  console.log(JSON.stringify({ ...proposal, values: proposal.values.map(String) }, null, 2));

  const governorAddress = process.env.KANON_GOVERNOR;
  if (process.env.KANON_PROPOSE !== "1") return;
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
