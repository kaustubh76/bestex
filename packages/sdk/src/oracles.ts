/**
 * Off-chain mirror of the policy's oracle math (used to seed and realign
 * testnet pools, and for dashboards). The on-chain policy remains the
 * authority; `BestexClient.quote()` reads it directly.
 */
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { Chain } from "./tx.js";
import type { FeedKey, OracleSourceInput } from "./policy.js";

const PRICE_DECIMALS = 14n;

function feedArgs(f: FeedKey, src: OracleSourceInput): xdr.ScVal[] {
  switch (f.kind) {
    case "Sep40":
      return [
        "other" in f.asset
          ? xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(f.asset.other)])
          : xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), nativeToScVal(f.asset.stellar, { type: "address" })]),
      ];
    case "RedStone":
      return [xdr.ScVal.scvString(f.feed)];
    case "Chainlink":
      return [xdr.ScVal.scvBytes(Buffer.from(f.dataIdHex, "hex")), nativeToScVal(src.decimals, { type: "u32" })];
  }
}

const FN = { Sep40: "lastprice", RedStone: "read_price_data_for_feed", Chainlink: "latest_round" } as const;

/** USD price at 14 decimals and its timestamp (s), or null if unavailable. */
export async function readPrice(chain: Chain, src: OracleSourceInput, f: FeedKey): Promise<{ price: bigint; ts: number } | null> {
  try {
    const r: any = await chain.read(src.oracle, FN[f.kind], feedArgs(f, src));
    if (r === undefined || r === null) return null;
    let raw: bigint, ts: number;
    if (f.kind === "Sep40") [raw, ts] = [BigInt(r.price), Number(r.timestamp)];
    else if (f.kind === "RedStone") [raw, ts] = [BigInt(r.price), Math.floor(Number(r.package_timestamp) / 1000)];
    else [raw, ts] = [BigInt(r.answer), Number(r.timestamp)];
    const d = BigInt(src.decimals);
    const price = d >= PRICE_DECIMALS ? raw / 10n ** (d - PRICE_DECIMALS) : raw * 10n ** (PRICE_DECIMALS - d);
    return price > 0n ? { price, ts } : null;
  } catch {
    return null;
  }
}

export interface PairReading {
  label: string;
  fresh: boolean;
  /** token_out per token_in (14 decimals). */
  rate: bigint;
  ageS: number;
}

/** Median fresh cross rate (token_out per token_in, 14 decimals), like the policy. */
export async function medianRate(
  chain: Chain,
  sources: OracleSourceInput[],
  feedsIn: FeedKey[],
  feedsOut: FeedKey[],
  minSources = 2,
): Promise<{ rate: bigint; readings: PairReading[] }> {
  const now = Math.floor(Date.now() / 1000);
  const readings = await Promise.all(
    sources.map(async (s, i) => {
      const [a, b] = await Promise.all([readPrice(chain, s, feedsIn[i]!), readPrice(chain, s, feedsOut[i]!)]);
      if (!a || !b) return { label: s.label, fresh: false, rate: 0n, ageS: Infinity };
      const ageS = now - Math.min(a.ts, b.ts);
      return { label: s.label, fresh: ageS <= s.maxAgeS, rate: (a.price * 10n ** PRICE_DECIMALS) / b.price, ageS };
    }),
  );
  const fresh = readings.filter((r) => r.fresh).map((r) => r.rate).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  if (fresh.length < minSources) throw new Error(`only ${fresh.length} fresh oracle sources`);
  const n = fresh.length;
  const rate = n % 2 ? fresh[(n - 1) / 2]! : (fresh[n / 2 - 1]! + fresh[n / 2]!) / 2n;
  return { rate, readings };
}
