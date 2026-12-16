/**
 * Soroswap v1.0 (github.com/soroswap/core, vendored wasm in wasm/vendor/soroswap).
 * Venue 1 = the public Soroswap testnet deployment; venue 2 = our own instance
 * deployed from the identical v1.0 wasm.
 */
import { join } from "node:path";
import { Address, Keypair, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { deployContract, uploadWasm, type Chain } from "@bestex/sdk";
import { ROOT } from "./keys.js";

export const PUBLIC_SOROSWAP_TESTNET = {
  factory: "CDP3HMUH6SMS3S7NPGNDJLULCOXXEPSHY4JKUKMBNQMATHDHWXRRJTBY",
  router: "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD",
};

export interface SoroswapInstance {
  label: string;
  factory: string;
  router: string;
  selfDeployed: boolean;
}

const vendored = (n: string) => join(ROOT, "wasm/vendor/soroswap", `soroswap_${n}.optimized.wasm`);
const addr = (a: string) => Address.fromString(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint | number) => nativeToScVal(BigInt(v), { type: "u64" });

export async function deploySoroswap(chain: Chain, deployer: Keypair, label: string): Promise<SoroswapInstance> {
  const pairHash = await uploadWasm(chain, deployer, vendored("pair"));
  const factoryHash = await uploadWasm(chain, deployer, vendored("factory"));
  const routerHash = await uploadWasm(chain, deployer, vendored("router"));
  const factory = await deployContract(chain, deployer, factoryHash);
  // Soroswap v1.0 uses unauthenticated `initialize` (first caller wins): do it immediately.
  await chain.invoke({
    source: deployer,
    contract: factory,
    fn: "initialize",
    args: [addr(deployer.publicKey()), xdr.ScVal.scvBytes(Buffer.from(pairHash, "hex"))],
  });
  const router = await deployContract(chain, deployer, routerHash);
  await chain.invoke({ source: deployer, contract: router, fn: "initialize", args: [addr(factory)] });
  return { label, factory, router, selfDeployed: true };
}

const deadline = () => u64(Math.floor(Date.now() / 1000) + 3600);

/** Adds liquidity from a G-account (tx source), creating the pair if needed. */
export async function addLiquidity(
  chain: Chain,
  lp: Keypair,
  inst: SoroswapInstance,
  tokenA: string,
  tokenB: string,
  amountA: bigint,
  amountB: bigint,
) {
  return chain.invoke({
    source: lp,
    contract: inst.router,
    fn: "add_liquidity",
    args: [addr(tokenA), addr(tokenB), i128(amountA), i128(amountB), i128(0n), i128(0n), addr(lp.publicKey()), deadline()],
  });
}

export async function getPair(chain: Chain, inst: SoroswapInstance, a: string, b: string): Promise<string | null> {
  try {
    return (await chain.read(inst.factory, "get_pair", [addr(a), addr(b)])) as string;
  } catch {
    return null;
  }
}

export interface PairState {
  pair: string;
  token0: string;
  token1: string;
  reserve0: bigint;
  reserve1: bigint;
}

export async function pairState(chain: Chain, pair: string): Promise<PairState> {
  const [r0, r1] = (await chain.read(pair, "get_reserves", [])) as [bigint, bigint];
  const token0 = (await chain.read(pair, "token_0", [])) as string;
  const token1 = (await chain.read(pair, "token_1", [])) as string;
  return { pair, token0, token1, reserve0: BigInt(r0), reserve1: BigInt(r1) };
}

/** Soroswap v1.0 get_amount_out: fee = ceil(3*in/1000). */
export function amountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  const fee = (amountIn * 3n + 999n) / 1000n;
  const net = amountIn - fee;
  return (net * reserveOut) / (reserveIn + net);
}

/** Router swap from a G-account (tx source). */
export async function routerSwap(
  chain: Chain,
  trader: Keypair,
  inst: SoroswapInstance,
  path: string[],
  amountIn: bigint,
  minOut = 0n,
) {
  return chain.invoke({
    source: trader,
    contract: inst.router,
    fn: "swap_exact_tokens_for_tokens",
    args: [i128(amountIn), i128(minOut), xdr.ScVal.scvVec(path.map(addr)), addr(trader.publicKey()), deadline()],
  });
}
