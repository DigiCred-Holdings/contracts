import { ethers } from "hardhat";
import { ZeroAddress, getAddress, keccak256 } from "ethers";

// The pauser is a Safe that kanon-vdr-besu-genesis/safe/deploy-safe.mjs deploys: @safe-global/safe-contracts 1.4.1, a
// SafeProxy over its own SafeL2 singleton and CompatibilityFallbackHandler. Runtime code hashes of those builds:
export const SAFE_PROXY_RUNTIME_HASH = "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c";
export const SAFE_L2_RUNTIME_HASH = "0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff";
export const SAFE_FALLBACK_HANDLER_RUNTIME_HASH = "0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9";

const SENTINEL = "0x0000000000000000000000000000000000000001";
// GuardManager.GUARD_STORAGE_SLOT and FallbackManager.FALLBACK_HANDLER_STORAGE_SLOT of Safe 1.4.1
export const SAFE_GUARD_SLOT = "0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8";
export const SAFE_FALLBACK_HANDLER_SLOT = "0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5";

const SAFE_ABI = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
];

export interface PauserExpectation {
  owners: string[];
  threshold: number;
}

export interface PauserReport {
  problems: string[];
  owners: string[];
  threshold: bigint | null;
}

async function codeHash(address: string): Promise<string | null> {
  const code = await ethers.provider.getCode(address);
  return code === "0x" ? null : keccak256(code);
}

async function slotAddress(address: string, slot: string | number): Promise<string> {
  return getAddress("0x" + (await ethers.provider.getStorage(address, slot)).slice(26));
}

/**
 * Whoever controls the pauser can pause the resolver and every registry. So it must be a Safe 1.4.1 run by exactly the
 * expected signers: no module (which acts without signatures), no guard and only the stock fallback handler (a foreign
 * one lets anyone call another contract as the Safe).
 */
export async function vetPauserSafe(address: string, want: PauserExpectation): Promise<PauserReport> {
  const proxyHash = await codeHash(address);
  if (proxyHash === null) return { problems: [`${address} has no code, the pauser has to be a Safe`], owners: [], threshold: null };
  if (proxyHash !== SAFE_PROXY_RUNTIME_HASH) {
    return { problems: [`${address} does not run the SafeProxy 1.4.1 runtime (code hash ${proxyHash})`], owners: [], threshold: null };
  }
  const problems: string[] = [];
  const singleton = await slotAddress(address, 0);
  if ((await codeHash(singleton)) !== SAFE_L2_RUNTIME_HASH) {
    return { problems: [`${address}: its singleton ${singleton} does not run SafeL2 1.4.1`], owners: [], threshold: null };
  }
  const safe = new ethers.Contract(address, SAFE_ABI, ethers.provider);
  const owners = ((await safe.getOwners()) as string[]).map((a) => getAddress(a));
  const threshold = (await safe.getThreshold()) as bigint;
  const sorted = (xs: string[]): string => [...xs].sort().join(", ");
  if (sorted(owners) !== sorted(want.owners)) problems.push(`${address}: owners are [${owners.join(", ")}], the config says [${want.owners.join(", ")}]`);
  if (threshold !== BigInt(want.threshold)) problems.push(`${address}: threshold is ${threshold}, the config says ${want.threshold}`);
  const [modules] = (await safe.getModulesPaginated(SENTINEL, 10)) as [string[], string];
  if (modules.length > 0) problems.push(`${address}: has modules [${modules.join(", ")}], which act without the signers`);
  const guard = await slotAddress(address, SAFE_GUARD_SLOT);
  if (guard !== ZeroAddress) problems.push(`${address}: has a guard ${guard}`);
  const handler = await slotAddress(address, SAFE_FALLBACK_HANDLER_SLOT);
  if (handler !== ZeroAddress && (await codeHash(handler)) !== SAFE_FALLBACK_HANDLER_RUNTIME_HASH) {
    problems.push(`${address}: fallback handler ${handler} is not the CompatibilityFallbackHandler 1.4.1`);
  }
  return { problems, owners, threshold };
}
