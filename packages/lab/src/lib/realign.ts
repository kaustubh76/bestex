/**
 * Testnet pool keeper. Seeded testnet pools don't arbitrage themselves, so
 * before each benchmark run a market maker trades every honest pool back to
 * the live oracle median (exact Soroswap v1.0 math). Disclosed as testnet
 * scaffolding: on mainnet, arbitrageurs do this.
 */
import type { Keypair } from "@stellar/stellar-sdk";
import { medianRate, testnetFeeds, testnetSources, type Chain } from "@bestex/sdk";
import type { Deployment } from "./deployment.js";
import { amountOut, pairState, routerSwap, type SoroswapInstance } from "./soroswap.js";

const SCALE = 10n ** 14n;

/** USDC per BTC (14 decimals) from the oracle median. */
export async function oracleBtcPrice(chain: Chain): Promise<bigint> {
  const { rate } = await medianRate(chain, testnetSources(true), testnetFeeds("BTC", true), testnetFeeds("USDC", true));
  return rate;
}

/** Smallest input that moves the pool price (reserve_quote / reserve_base) to `target`. */
function solve(rIn: bigint, rOut: bigint, priceAfter: (rIn2: bigint, rOut2: bigint) => bigint, target: bigint, up: boolean): bigint {
  let lo = 0n;
  let hi = rIn; // never more than doubling the input reserve
  for (let i = 0; i < 128 && lo < hi; i++) {
    const mid = (lo + hi) / 2n;
    const out = amountOut(mid || 1n, rIn, rOut);
    const p = priceAfter(rIn + mid, rOut - out);
    if (up ? p < target : p > target) lo = mid + 1n;
    else hi = mid;
  }
  return lo;
}

export interface RealignResult {
  pool: string;
  beforeBps: number;
  afterBps: number;
  tx?: string;
}

export async function realignPool(
  chain: Chain, mm: Keypair, venue: SoroswapInstance, pool: string, usdc: string, btc: string, target: bigint, tolBps = 5,
): Promise<RealignResult> {
  const read = async () => {
    const s = await pairState(chain, pool);
    const usdcIs0 = s.token0 === usdc;
    return { ru: usdcIs0 ? s.reserve0 : s.reserve1, rb: usdcIs0 ? s.reserve1 : s.reserve0 };
  };
  const devBps = (ru: bigint, rb: bigint) => Number(((ru * SCALE) / rb - target) * 10_000n / target);
  const { ru, rb } = await read();
  const beforeBps = devBps(ru, rb);
  if (Math.abs(beforeBps) <= tolBps) return { pool, beforeBps, afterBps: beforeBps };
  let tx: string;
  if (beforeBps < 0) {
    // BTC too cheap in the pool: buy BTC with USDC.
    const x = solve(ru, rb, (u, b) => (u * SCALE) / b, target, true);
    tx = (await routerSwap(chain, mm, venue, [usdc, btc], x)).hash;
  } else {
    // BTC too expensive: sell BTC for USDC.
    const y = solve(rb, ru, (b, u) => (u * SCALE) / b, target, false);
    tx = (await routerSwap(chain, mm, venue, [btc, usdc], y)).hash;
  }
  const after = await read();
  return { pool, beforeBps, afterBps: devBps(after.ru, after.rb), tx };
}

export async function realign(chain: Chain, mm: Keypair, d: Deployment, target?: bigint): Promise<{ target: bigint; pools: RealignResult[] }> {
  const t = target ?? (await oracleBtcPrice(chain));
  const pools = [];
  for (const [venue, pool] of [[d.venues.v1, d.pools.v1], [d.venues.v2, d.pools.v2]] as const) {
    pools.push(await realignPool(chain, mm, venue, pool, d.tokens.tUSDC.sac, d.tokens.tBTC.sac, t));
  }
  return { target: t, pools };
}
