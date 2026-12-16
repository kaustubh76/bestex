/** Encoders/decoders for the Bestex Policy's install params and views. */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => Address.fromString(a).toScVal();
const u32 = (n: number) => xdr.ScVal.scvU32(n);
const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: "u64" });
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
/** contracttype struct → ScMap with keys sorted (host requirement). */
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })),
  );

export type OracleKind = "Sep40" | "RedStone" | "Chainlink";
const KIND: Record<OracleKind, number> = { Sep40: 0, RedStone: 1, Chainlink: 2 };

export type FeedKey =
  | { kind: "Sep40"; asset: { other: string } | { stellar: string } }
  | { kind: "RedStone"; feed: string }
  | { kind: "Chainlink"; dataIdHex: string };

export interface OracleSourceInput {
  label: string;
  kind: OracleKind;
  oracle: string;
  decimals: number;
  maxAgeS: number;
}

export interface TokenConfigInput {
  token: string;
  decimals: number;
  feeds: FeedKey[];
  maxAmountIn: bigint;
}

export interface PolicyParamsInput {
  executor: string;
  sources: OracleSourceInput[];
  tokens: TokenConfigInput[];
  pairs: [string, string][];
  floorBps: number;
  maxDevBps: number;
  minSources: number;
  maxDeadlineS: number;
}

function feedKeyScVal(f: FeedKey): xdr.ScVal {
  switch (f.kind) {
    case "Sep40": {
      const a =
        "other" in f.asset
          ? xdr.ScVal.scvVec([sym("Other"), sym(f.asset.other)])
          : xdr.ScVal.scvVec([sym("Stellar"), addr(f.asset.stellar)]);
      return xdr.ScVal.scvVec([sym("Sep40"), a]);
    }
    case "RedStone":
      return xdr.ScVal.scvVec([sym("RedStone"), xdr.ScVal.scvString(f.feed)]);
    case "Chainlink":
      return xdr.ScVal.scvVec([sym("Chainlink"), xdr.ScVal.scvBytes(Buffer.from(f.dataIdHex, "hex"))]);
  }
}

export function policyParamsScVal(p: PolicyParamsInput): xdr.ScVal {
  return struct({
    executor: addr(p.executor),
    floor_bps: u32(p.floorBps),
    max_deadline_s: u64(p.maxDeadlineS),
    max_dev_bps: u32(p.maxDevBps),
    min_sources: u32(p.minSources),
    pairs: xdr.ScVal.scvVec(p.pairs.map(([a, b]) => struct({ a: addr(a), b: addr(b) }))),
    sources: xdr.ScVal.scvVec(
      p.sources.map((s) =>
        struct({
          decimals: u32(s.decimals),
          kind: u32(KIND[s.kind]),
          label: sym(s.label),
          max_age_s: u64(s.maxAgeS),
          oracle: addr(s.oracle),
        }),
      ),
    ),
    tokens: xdr.ScVal.scvVec(
      p.tokens.map((t) =>
        struct({
          decimals: u32(t.decimals),
          feeds: xdr.ScVal.scvVec(t.feeds.map(feedKeyScVal)),
          max_amount_in: i128(t.maxAmountIn),
          token: addr(t.token),
        }),
      ),
    ),
  });
}

export interface SourceReading {
  label: string;
  fresh: boolean;
  rate: bigint;
  priceIn: bigint;
  priceOut: bigint;
  ageS: bigint;
}

export interface FairQuote {
  fairOut: bigint;
  floorOut: bigint;
  rate: bigint;
  freshSources: number;
  devBps: number;
  readings: SourceReading[];
}

const NO_AGE = (1n << 64n) - 1n;

export function decodeReading(r: any): SourceReading {
  return {
    label: String(r.label),
    fresh: Boolean(r.fresh),
    rate: BigInt(r.rate),
    priceIn: BigInt(r.price_in),
    priceOut: BigInt(r.price_out),
    ageS: BigInt(r.age_s),
  };
}

export const readingAvailable = (r: SourceReading) => r.ageS !== NO_AGE;

export function decodeFairQuote(q: any): FairQuote {
  return {
    fairOut: BigInt(q.fair_out),
    floorOut: BigInt(q.floor_out),
    rate: BigInt(q.rate),
    freshSources: Number(q.fresh_sources),
    devBps: Number(q.dev_bps),
    readings: (q.readings as any[]).map(decodeReading),
  };
}

/** Live testnet oracle sources (verified 16 Dec 2026). */
export const TESTNET_ORACLES = {
  reflector: "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
  redstone: "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3",
  chainlink: "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4",
} as const;

export const CHAINLINK_FEED_IDS = {
  BTC: "01a0b4d920000332000000000000000000000000000000000000000000000000",
  USDC: "01a80ff216000332000000000000000000000000000000000000000000000000",
  XLM: "017be2f55a000332000000000000000000000000000000000000000000000000",
  EURC: "01962615c3000332000000000000000000000000000000000000000000000000",
} as const;

/** The default oracle set for a token priced as `symbol` on all three testnet sources. */
export function testnetFeeds(symbol: "BTC" | "USDC", withChainlink: boolean): FeedKey[] {
  const f: FeedKey[] = [
    { kind: "Sep40", asset: { other: symbol } },
    { kind: "RedStone", feed: symbol },
  ];
  if (withChainlink) f.push({ kind: "Chainlink", dataIdHex: CHAINLINK_FEED_IDS[symbol] });
  return f;
}

export function testnetSources(withChainlink: boolean): OracleSourceInput[] {
  const s: OracleSourceInput[] = [
    { label: "reflector", kind: "Sep40", oracle: TESTNET_ORACLES.reflector, decimals: 14, maxAgeS: 900 },
    // RedStone pushes on deviation (≤0.5%) with a long heartbeat: fresh-within-threshold by construction.
    { label: "redstone", kind: "RedStone", oracle: TESTNET_ORACLES.redstone, decimals: 8, maxAgeS: 6 * 3600 },
  ];
  if (withChainlink)
    s.push({ label: "chainlink", kind: "Chainlink", oracle: TESTNET_ORACLES.chainlink, decimals: 14, maxAgeS: 90_000 });
  return s;
}
