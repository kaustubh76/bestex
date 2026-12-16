import { readFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { Address, Keypair, Operation, xdr } from "@stellar/stellar-sdk";
import type { Chain } from "./tx.js";

export const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Uploads wasm unless the code entry already exists; returns its hash (hex). */
export async function uploadWasm(chain: Chain, source: Keypair, wasmPath: string): Promise<string> {
  const wasm = readFileSync(wasmPath);
  const h = sha256Hex(wasm);
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(h, "hex") }));
  const existing = await chain.server.getLedgerEntries(key);
  if (existing.entries.length === 0) {
    await chain.sendOp(source, Operation.uploadContractWasm({ wasm }));
  }
  return h;
}

/** Deploys a contract instance from an uploaded wasm hash, running its constructor. */
export async function deployContract(
  chain: Chain,
  source: Keypair,
  wasmHashHex: string,
  constructorArgs: xdr.ScVal[] = [],
  salt: Buffer = randomBytes(32),
): Promise<string> {
  const res = await chain.sendOp(
    source,
    Operation.createCustomContract({
      address: Address.fromString(source.publicKey()),
      wasmHash: Buffer.from(wasmHashHex, "hex"),
      constructorArgs,
      salt,
    }),
  );
  const id = res.returnValue;
  if (typeof id !== "string") throw new Error(`deploy returned ${String(id)}`);
  return id;
}
