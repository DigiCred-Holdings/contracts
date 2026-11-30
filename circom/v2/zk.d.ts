declare module "snarkjs" {
  export type Signals = string[];
  export interface Groth16Proof {
    pi_a: string[];
    pi_b: string[][];
    pi_c: string[];
    protocol: string;
    curve: string;
  }
  export interface VerificationKey {
    protocol: string;
    curve: string;
    nPublic: number;
    [key: string]: unknown;
  }
  export type CircuitInput = Record<string, bigint | string | number | (bigint | string | number)[]>;
  export interface Logger {
    info(msg: string): void;
  }
  export const groth16: {
    fullProve(input: CircuitInput, wasm: string, zkey: string): Promise<{ proof: Groth16Proof; publicSignals: Signals }>;
    verify(vk: VerificationKey, publicSignals: Signals, proof: Groth16Proof): Promise<boolean>;
    exportSolidityCallData(proof: Groth16Proof, publicSignals: Signals): Promise<string>;
  };
  export const wtns: {
    calculate(input: CircuitInput, wasm: string, out: { type: "mem"; data?: Uint8Array }): Promise<void>;
  };
  export const zKey: {
    exportVerificationKey(zkey: string): Promise<VerificationKey>;
  };
  export const r1cs: {
    info(
      file: string,
      logger?: Logger,
    ): Promise<{ nVars: number; nConstraints: number; nPubInputs: number; nPrvInputs: number; nOutputs: number }>;
  };
}

declare module "circomlibjs" {
  export interface Poseidon {
    (inputs: bigint[]): Uint8Array;
    F: { toObject(v: Uint8Array): bigint };
  }
  export function buildPoseidon(): Promise<Poseidon>;
}
