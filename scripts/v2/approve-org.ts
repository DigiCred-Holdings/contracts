import { ethers } from "hardhat";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { Signer, ZeroAddress, getAddress, isAddress } from "ethers";
import { DEV_CHAIN_IDS, proposeAndExecute } from "./lib";

const PENDING = 1n;
const APPROVED = 2n;
const NO_ORG = "0x" + "00".repeat(16);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface VdrAddresses {
  governor: string;
  orgRegistry: string;
  didRegistry: string;
}

export function orgIdBytes(orgId: string): string {
  if (!UUID_V4.test(orgId)) throw new Error(`not a lowercase uuid v4: ${orgId}`);
  return "0x" + orgId.replace(/-/g, "");
}

/** One key set casts every vote here, so this stays off production, where each member votes with their own key. */
export function requireDevChain(chainId: bigint): void {
  if (!DEV_CHAIN_IDS.includes(chainId)) {
    throw new Error(`refusing to approve on chain ${chainId}: on production each member votes with their own key`);
  }
}

/** Registers an APPROVED org with `admin`, the signing address CrMS shows, and returns its id. */
export async function addOrg(vdr: VdrAddresses, admin: string, name: string, voters: Signer[]): Promise<string> {
  requireDevChain((await ethers.provider.getNetwork()).chainId);
  if (!isAddress(admin) || getAddress(admin) === ZeroAddress) throw new Error(`not an address: ${admin}`);
  const orgs = await ethers.getContractAt("KanonOrgRegistry", vdr.orgRegistry);
  const existing = await orgs.orgOf(admin);
  if (existing !== NO_ORG) throw new Error(`${admin} already belongs to org ${existing}`);
  const orgId = randomUUID();
  const caps = { canRegisterDid: true, canCreateOwnSchemas: true, canIssue: true };
  const data = orgs.interface.encodeFunctionData("registerOrg", [orgIdBytes(orgId), getAddress(admin), name, caps, APPROVED]);
  await propose(vdr, vdr.orgRegistry, data, `Register org ${name} (${orgId})`, voters);
  return orgId;
}

/** Moves the org's PENDING DID to APPROVED. */
export async function approveDid(vdr: VdrAddresses, orgId: string, voters: Signer[]): Promise<void> {
  requireDevChain((await ethers.provider.getNetwork()).chainId);
  const id = orgIdBytes(orgId);
  const dids = await ethers.getContractAt("KanonDidRegistry", vdr.didRegistry);
  const [didStatus] = await dids.stateOf(id);
  if (didStatus !== PENDING) throw new Error(`the DID of org ${orgId} has status ${didStatus}, not PENDING (1)`);
  const data = dids.interface.encodeFunctionData("setDidStatus", [id, APPROVED]);
  await propose(vdr, vdr.didRegistry, data, `Approve DID of org ${orgId}`, voters);
}

async function propose(vdr: VdrAddresses, target: string, data: string, what: string, voters: Signer[]): Promise<void> {
  const governor = await ethers.getContractAt("KanonGovernor", vdr.governor, voters[0]);
  const block = await ethers.provider.getBlockNumber();
  await proposeAndExecute(governor, [target], [0n], [data], `${what}, proposed at block ${block}`, voters);
}

async function main(): Promise<void> {
  const { ORG_ADDRESS, ORG_NAME, ORG_ID } = process.env;
  const adding = ORG_ADDRESS !== undefined && ORG_NAME !== undefined && ORG_ID === undefined;
  if (!adding && (ORG_ID === undefined || ORG_ADDRESS !== undefined)) {
    throw new Error("set ORG_ADDRESS and ORG_NAME to add an org, or ORG_ID to approve its DID");
  }
  const { chainId } = await ethers.provider.getNetwork();
  requireDevChain(chainId);
  const file = process.env.KANON_DEPLOYMENT_FILE ?? join(__dirname, "..", "..", "deployments", "v2", `kanon-${chainId}.json`);
  const name = process.env.KANON_VDR ?? "wyotest";
  const vdr = (JSON.parse(readFileSync(file, "utf8")) as { vdrs: Record<string, VdrAddresses> }).vdrs[name];
  if (vdr === undefined) throw new Error(`VDR ${name} is not in ${file}`);
  const voters = await ethers.getSigners();

  if (adding) {
    console.log(`adding ${ORG_NAME} to ${name}`);
    console.log(`added, org id ${await addOrg(vdr, ORG_ADDRESS, ORG_NAME, voters)}`);
  } else {
    console.log(`approving the DID of ${ORG_ID} on ${name}`);
    await approveDid(vdr, ORG_ID as string, voters);
    console.log(`approved, did:kanon:${name}:org:${ORG_ID}`);
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
