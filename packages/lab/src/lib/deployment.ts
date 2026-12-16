import type { TestAsset } from "./assets.js";
import type { SoroswapInstance } from "./soroswap.js";
import { loadJson, saveJson } from "./keys.js";

export interface WalletRecord {
  account: string;
  kind: "A" | "B";
  /** Rule ids: 0 = owner (Default). */
  rules: Record<string, number>;
  fundedUsdc: string;
}

export interface Deployment {
  network: "testnet";
  createdAt: string;
  wasm: Record<string, string>;
  contracts: {
    verifier: string;
    policy: string;
    executor: string;
    baselinePolicy: string;
    spendingLimit: string;
    mockOracle: string;
  };
  tokens: { tUSDC: TestAsset; tBTC: TestAsset };
  venues: { v1: SoroswapInstance; v2: SoroswapInstance };
  pools: { v1: string; v2: string };
  wallets: { A: WalletRecord; B: WalletRecord };
  /** label → tx hash (for DEPLOYMENTS.md). */
  txs: Record<string, string>;
  seedPrice: string;
}

export const DEPLOYMENT_FILE = "deployment.json";
export const loadDeployment = () => {
  const d = loadJson<Deployment>(DEPLOYMENT_FILE);
  if (!d) throw new Error("no deployment found — run `pnpm lab deploy` first");
  return d;
};
export const saveDeployment = (d: Deployment) => saveJson(DEPLOYMENT_FILE, d);
