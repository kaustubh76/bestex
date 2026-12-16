/** Loads the local Bestex deployment (written by `pnpm lab deploy`) and the agent's key. */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { Chain, TESTNET, type BestexAccountRef, type Role, type TokenBook } from "@bestex/sdk";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "../../..");
export const HOME = process.env.BESTEX_HOME ?? join(ROOT, ".bestex");

export interface Loaded {
  chain: Chain;
  ref: BestexAccountRef;
  feePayer: Keypair;
  tokens: TokenBook;
  symbols: Record<string, string>;
  roles: Record<string, Role>;
}

export function load(): Loaded {
  const dep = join(HOME, "deployment.json");
  const keys = join(HOME, "keys.json");
  if (!existsSync(dep) || !existsSync(keys)) {
    throw new Error(`No Bestex deployment in ${HOME}. Run \`pnpm lab deploy\` first (or set BESTEX_HOME).`);
  }
  const d = JSON.parse(readFileSync(dep, "utf8"));
  const k = JSON.parse(readFileSync(keys, "utf8")) as Record<string, string>;
  const wallet = d.wallets[process.env.BESTEX_WALLET ?? "B"];
  const tokens: TokenBook = {
    [d.tokens.tUSDC.sac]: { symbol: "tUSDC", decimals: 7 },
    [d.tokens.tBTC.sac]: { symbol: "tBTC", decimals: 7 },
  };
  const roles: Record<string, Role> = {
    [d.tokens.tUSDC.sac]: "token", [d.tokens.tBTC.sac]: "token",
    [d.pools.v1]: "amm", [d.pools.v2]: "amm",
    [d.contracts.policy]: "policy", [d.contracts.executor]: "executor", [wallet.account]: "account",
  };
  return {
    chain: new Chain(TESTNET),
    feePayer: Keypair.fromSecret(k.feeB!),
    tokens,
    symbols: { tUSDC: d.tokens.tUSDC.sac, tBTC: d.tokens.tBTC.sac, USDC: d.tokens.tUSDC.sac, BTC: d.tokens.tBTC.sac },
    roles,
    ref: {
      account: wallet.account,
      executor: d.contracts.executor,
      policy: d.contracts.policy,
      ruleId: wallet.rules["agent-intent"] ?? 1,
      agent: { verifier: d.contracts.verifier, keypair: Keypair.fromSecret(k.agentB!) },
      roles,
    },
  };
}

export function journal(entry: Record<string, unknown>) {
  try {
    appendFileSync(join(HOME, "journal.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...entry }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");
  } catch {
    /* journaling is best effort */
  }
}

export function readJournal(): Record<string, any>[] {
  const p = join(HOME, "journal.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
