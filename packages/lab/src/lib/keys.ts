import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

/** Repo root (packages/lab/src/lib → ../../../..). */
export const ROOT = join(dirname(new URL(import.meta.url).pathname), "../../../..");
export const STATE_DIR = join(ROOT, ".bestex");

/** Loads (or creates) a named keyring persisted under .bestex/ (gitignored). */
export function keyring(file: string, names: string[]): Record<string, Keypair> {
  const path = join(STATE_DIR, file);
  mkdirSync(dirname(path), { recursive: true });
  const stored: Record<string, string> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  let dirty = false;
  for (const n of names) {
    if (!stored[n]) {
      stored[n] = Keypair.random().secret();
      dirty = true;
    }
  }
  if (dirty) writeFileSync(path, JSON.stringify(stored, null, 2), { mode: 0o600 });
  return Object.fromEntries(names.map((n) => [n, Keypair.fromSecret(stored[n]!)]));
}

export function saveJson(file: string, data: unknown) {
  const path = join(STATE_DIR, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

export function loadJson<T>(file: string): T | undefined {
  const path = join(STATE_DIR, file);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
}

/** Committed release wasm (wasm/) first, then a local build (target/). */
export const wasmPath = (name: string) => {
  const committed = join(ROOT, "wasm", `${name}.wasm`);
  return existsSync(committed) ? committed : join(ROOT, "target/wasm32v1-none/release", `${name}.wasm`);
};
