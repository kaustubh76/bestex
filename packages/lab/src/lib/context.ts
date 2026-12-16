/** Shared runtime: chain, keys, logging. */
import { Chain, TESTNET } from "@bestex/sdk";
import { keyring } from "./keys.js";

export const KEY_NAMES = [
  // funded G-accounts
  "deployer", "issuer", "mm", "attacker", "feeA", "feeB",
  // Ed25519 signers (never funded; they only sign for smart accounts)
  "ownerA", "agentA", "ownerB", "agentB",
] as const;
export type KeyName = (typeof KEY_NAMES)[number];

export function runtime() {
  const chain = new Chain(TESTNET);
  const k = keyring("keys.json", [...KEY_NAMES]) as Record<KeyName, import("@stellar/stellar-sdk").Keypair>;
  return { chain, k };
}

const t0 = Date.now();
export const log = (scope: string, ...a: unknown[]) =>
  console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s] ${scope.padEnd(8)}`, ...a);
