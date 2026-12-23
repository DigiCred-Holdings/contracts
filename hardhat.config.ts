import { HardhatUserConfig, SolcUserConfig } from "hardhat/types";
import "@nomicfoundation/hardhat-toolbox";
import "@openzeppelin/hardhat-upgrades";
import "hardhat-contract-sizer";
import "hardhat-gas-reporter";

const POSEIDON_T4_SOLC: SolcUserConfig = {
  version: "0.8.24",
  settings: { optimizer: { enabled: true, runs: 200 }, viaIR: false, evmVersion: "cancun" },
};

const config: HardhatUserConfig = {
  solidity: {
    compilers: [
      {
        version: "0.8.24",
        settings: {
          optimizer: { enabled: true, runs: 200 },
          viaIR: true,
          // v2 needs Shanghai and Cancun, which chain 55055 turns on at its fork time.
          evmVersion: "cancun",
        },
      },
    ],
    overrides: {
      // about 32 KB under viaIR, over the 24 KB limit (docs/v2/REVOCATION.md section 2.1)
      "poseidon-solidity/PoseidonT4.sol": POSEIDON_T4_SOLC,
      "contracts/v2/lib/KanonPoseidonT4.sol": POSEIDON_T4_SOLC,
    },
  },
  networks: {
    hardhat: {
      hardfork: "cancun",
      blockGasLimit: 100_000_000,
      allowUnlimitedContractSize: false,
    },
    localhost: {
      url: process.env.KANON_LOCAL_RPC_URL || process.env.KANON_LOCAL_RPC || "http://127.0.0.1:8545",
    },
    // The v2 local Besu from kanon-vdr-besu-genesis README "Local chain for the v2 e2e". Account 0 is the only
    // allowlisted deployer there, accounts 1 to 4 only vote and pause (scripts/v2/deploy-local.ts).
    "besu-dev-local": {
      url: process.env.KANON_DEV_RPC_URL || "http://127.0.0.1:8545",
      chainId: 55056,
      accounts: {
        mnemonic: process.env.KANON_DEV_MNEMONIC || "test test test test test test test test test test test junk",
        count: 5,
      },
      timeout: 120_000,
      gasPrice: 0,
    },
    // Writes go through a tunnel to a node (the write endpoint is off). Signer 0 is the first key: the deploy key, or a member key for propose-deployers.ts.
    "kanon-55055": {
      url: process.env.KANON_55055_RPC_URL || "http://127.0.0.1:18545",
      chainId: 55055,
      accounts: (process.env.KANON_55055_KEYS ?? "").split(",").map((k) => k.trim()).filter((k) => k !== ""),
      timeout: 120_000,
      gasPrice: 0,
    },
    // The real dev box, through a tunnel to its node. besu-dev-local is a local test chain with the same chain id.
    "kanon-55056": {
      url: process.env.KANON_55056_RPC_URL || "http://127.0.0.1:18546",
      chainId: 55056,
      accounts: (process.env.KANON_55056_KEYS ?? "").split(",").map((k) => k.trim()).filter((k) => k !== ""),
      timeout: 120_000,
      gasPrice: 0,
    },
    "besu-local": {
      url: process.env.BESU_LOCAL_RPC_URL || "http://localhost:8545",
      chainId: 1947,
      accounts: process.env.BESU_DEPLOYER_KEY ? [process.env.BESU_DEPLOYER_KEY] : [],
      timeout: 60_000,
      gasPrice: 0,
    },
    // ── Ajna Inc Besu network — public-facing RPC at besu.ajna.inc.
    //    QBFT consensus, chainId 1947, gasPrice 0 (consortium chain).
    //    Operator-only: requires BESU_AJNA_DEPLOYER_KEY in env at deploy time.
    //    Override BESU_AJNA_RPC_URL if you need to hit an internal RPC pod
    //    (e.g. via port-forward) instead of the public endpoint.
    "besu-ajna": {
      url: process.env.BESU_AJNA_RPC_URL || "https://besu.ajna.inc",
      chainId: Number(process.env.BESU_AJNA_CHAIN_ID || 1947),
      accounts: process.env.BESU_AJNA_DEPLOYER_KEY
        ? [process.env.BESU_AJNA_DEPLOYER_KEY]
        : [],
      timeout: 120_000,
      gasPrice: 0,
    },
  },
  gasReporter: {
    enabled: process.env.REPORT_GAS === "true",
    currency: "USD",
    outputFile: process.env.REPORT_GAS === "true" ? "gas-report.txt" : undefined,
    noColors: process.env.REPORT_GAS === "true",
  },
  contractSizer: {
    runOnCompile: false,
    strict: false,
  },
  mocha: {
    timeout: 120_000,
  },
};

export default config;
