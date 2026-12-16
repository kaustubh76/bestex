/**
 * Mainnet TCA tape (read-only; no transactions).
 *
 * For each pair and trade size: the oracle fair value (median of the sources
 * that price both assets) vs what real Stellar venues would pay right now —
 * Horizon's best strict-send path (SDEX order books + classic AMM pools) and
 * the Soroswap router. The shortfall is what a naive agent with min_out = 0
 * would silently accept; a Bestex account with a 1% floor would refuse
 * anything worse than −100 bps.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { Chain, MAINNET } from "@bestex/sdk";

const ROOT = join(dirname(new URL(import.meta.url).pathname), "../../..");
const chain = new Chain(MAINNET);
const FLOOR_BPS = 100;

interface AssetDef {
  sym: string;
  sac: string;
  /** Classic asset for Horizon ("native" or CODE:ISSUER), read from the SAC's name(). */
  classic: string;
  decimals: number;
}
const A: Record<string, AssetDef> = {
  XLM: { sym: "XLM", sac: "CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA", classic: "native", decimals: 7 },
  USDC: { sym: "USDC", sac: "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75", classic: "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN", decimals: 7 },
  EURC: { sym: "EURC", sac: "CDTKPWPLOURQA2SGTKTUQOWRCBZEORB4BWBOMJ3D3ZTQQSGE5F6JBQLV", classic: "EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2", decimals: 7 },
  PYUSD: { sym: "PYUSD", sac: "CCCRWH6Q3FNP3I2I57BDLM5AFAT7O6OF6GKQOC6SSJNDAVRZ57SPHGU2", classic: "PYUSD:GDQE7IXJ4HUHV6RQHIUPRJSEZE4DRS5WY577O2FY6YQ5LVWZ7JZTU2V5", decimals: 7 },
};
const PAIRS: [string, string][] = [["XLM", "USDC"], ["USDC", "EURC"], ["USDC", "PYUSD"]];
const SIZES_USD = [100, 1_000, 10_000];

const SOURCES = {
  reflector: "CAFJZQWSED6YAWZU3GWRTOCNPPCGBN32L7QV43XX5LZLFTK6JLN34DLN", // CEX/DEX aggregate, USD, 14 dp
  redstone: "CBMGLKUQZVSAIL5CPDDAWSUY7MAKXISHMOZEVLMBUWBMFGHRJSR4WYRF", // SEP-40, USD, 8 dp
  reflectorDex: "CALI2BYU2JE6WVRUFYTS6MSBNEHGJ35P4AVCZYF3B6QOE3QKOB2PLE6M", // Stellar DEX, USDC-quoted, 14 dp
};
const SOROSWAP_ROUTER = "CAG5LRYQ5JVEUI5TEID72EYOVX44TTUJT5BQR2J6J77FH65PCCFAJDDH";
const MAX_AGE_S = 6 * 3600;

const other = (s: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(s)]);
const stellar = (a: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Stellar"), Address.fromString(a).toScVal()]);

async function price(source: keyof typeof SOURCES, a: AssetDef): Promise<number | null> {
  const arg = source === "reflector" ? other(a.sym) : stellar(a.sac);
  const r = (await chain.read(SOURCES[source], "lastprice", [arg]).catch(() => null)) as { price: bigint; timestamp: bigint } | null;
  if (!r) return null;
  const age = Math.floor(Date.now() / 1000) - Number(r.timestamp);
  if (age > MAX_AGE_S) return null; // stale readings are ignored, like the policy does
  return Number(r.price) / (source === "redstone" ? 1e8 : 1e14);
}

/** Median cross rate (units of `out` per unit of `in`) over the sources pricing both. */
async function fairRate(inA: AssetDef, outA: AssetDef) {
  const rates: { source: string; rate: number }[] = [];
  for (const s of Object.keys(SOURCES) as (keyof typeof SOURCES)[]) {
    const [pi, po] = await Promise.all([price(s, inA), price(s, outA)]);
    if (pi && po) rates.push({ source: s, rate: pi / po });
  }
  const sorted = rates.map((r) => r.rate).sort((x, y) => x - y);
  const n = sorted.length;
  const median = n === 0 ? NaN : n % 2 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
  const spreadBps = n > 1 ? Math.round(((sorted[n - 1]! - sorted[0]!) / sorted[0]!) * 10_000) : 0;
  return { median, rates, spreadBps };
}

/** USD price of an asset (median of the USD sources), used to size trades. */
async function usdPrice(a: AssetDef): Promise<number> {
  const ps = (await Promise.all([price("reflector", a), price("redstone", a)])).filter((x): x is number => x !== null).sort((x, y) => x - y);
  return ps.length ? ps.reduce((t, x) => t + x, 0) / ps.length : NaN;
}

function horizonAssetParams(prefix: string, c: string) {
  if (c === "native") return `${prefix}_asset_type=native`;
  const [code, issuer] = c.split(":");
  return `${prefix}_asset_type=${code!.length <= 4 ? "credit_alphanum4" : "credit_alphanum12"}&${prefix}_asset_code=${code}&${prefix}_asset_issuer=${issuer}`;
}

async function horizonBest(inA: AssetDef, outA: AssetDef, amountIn: number): Promise<number | null> {
  const dest = outA.classic === "native" ? "native" : encodeURIComponent(outA.classic);
  const url = `${MAINNET.horizonUrl}/paths/strict-send?${horizonAssetParams("source", inA.classic)}&source_amount=${amountIn.toFixed(7)}&destination_assets=${dest}`;
  const r = await fetch(url);
  if (!r.ok) return null;
  const recs = (((await r.json()) as any)._embedded?.records ?? []) as { destination_amount: string }[];
  return recs.length ? Math.max(...recs.map((x) => Number(x.destination_amount))) : null;
}

async function soroswapDirect(inA: AssetDef, outA: AssetDef, amountIn: number): Promise<number | null> {
  const units = BigInt(Math.round(amountIn * 10 ** inA.decimals));
  const r = (await chain
    .read(SOROSWAP_ROUTER, "router_get_amounts_out", [
      nativeToScVal(units, { type: "i128" }),
      xdr.ScVal.scvVec([Address.fromString(inA.sac).toScVal(), Address.fromString(outA.sac).toScVal()]),
    ])
    .catch(() => null)) as bigint[] | null;
  return r ? Number(r[r.length - 1]) / 10 ** outA.decimals : null;
}

export interface TapeRow {
  pair: string;
  sizeUsd: number;
  amountIn: number;
  fairOut: number;
  venue: string;
  quoteOut: number | null;
  shortfallBps: number | null;
  naiveAccepts: boolean;
  bestexAccepts: boolean | null;
}

const rows: TapeRow[] = [];
const fairs: Record<string, { median: number; spreadBps: number; sources: { source: string; rate: number }[] }> = {};
for (const [i, o] of PAIRS) {
  const inA = A[i]!;
  const outA = A[o]!;
  const fair = await fairRate(inA, outA);
  const px = await usdPrice(inA);
  fairs[`${i}/${o}`] = { median: fair.median, spreadBps: fair.spreadBps, sources: fair.rates };
  for (const size of SIZES_USD) {
    const amountIn = size / px;
    const fairOut = amountIn * fair.median;
    const quotes: [string, number | null][] = [
      ["Horizon best path (SDEX + AMMs)", await horizonBest(inA, outA, amountIn)],
      ["Soroswap router (direct pool)", await soroswapDirect(inA, outA, amountIn)],
    ];
    for (const [venue, q] of quotes) {
      const shortfallBps = q === null ? null : Math.round(((q - fairOut) / fairOut) * 10_000);
      rows.push({
        pair: `${i} → ${o}`,
        sizeUsd: size,
        amountIn: Number(amountIn.toFixed(4)),
        fairOut: Number(fairOut.toFixed(6)),
        venue,
        quoteOut: q === null ? null : Number(q.toFixed(6)),
        shortfallBps,
        naiveAccepts: q !== null,
        bestexAccepts: shortfallBps === null ? null : shortfallBps >= -FLOOR_BPS,
      });
    }
  }
}

const quoted = rows.filter((r) => r.shortfallBps !== null);
const worst = [...quoted].sort((a, b) => a.shortfallBps! - b.shortfallBps!)[0];
const refused = rows.filter((r) => r.bestexAccepts === false).length;
const capturedAt = new Date().toISOString();
const summary = worst
  ? `On Stellar mainnet right now, the worst quote in this tape is ${worst.venue} for ${worst.pair} at $${worst.sizeUsd.toLocaleString()}: ${(worst.shortfallBps! / 100).toFixed(2)}% vs the oracle fair value. An agent with min_out = 0 accepts all ${quoted.length} quotes; a Bestex account with a 1% floor refuses ${refused} of them and fills only where a venue is within 1% of fair.`
  : "No venue quotes available.";
const tape = {
  capturedAt,
  network: "mainnet (read-only)",
  floorBps: FLOOR_BPS,
  sources:
    "Reflector (CEX/DEX, USD), RedStone (SEP-40, USD), Reflector Stellar-DEX (USDC-quoted) — median of fresh sources pricing both assets; Horizon /paths/strict-send; Soroswap router router_get_amounts_out (simulated)",
  summary,
  fair: fairs,
  rows,
};
mkdirSync(join(ROOT, "runs"), { recursive: true });
writeFileSync(join(ROOT, "runs/tape-latest.json"), JSON.stringify(tape, null, 2));
const csv = ["pair,size_usd,amount_in,fair_out,venue,quote_out,shortfall_bps,naive_accepts,bestex_accepts"]
  .concat(rows.map((r) => [r.pair, r.sizeUsd, r.amountIn, r.fairOut, `"${r.venue}"`, r.quoteOut ?? "", r.shortfallBps ?? "", r.naiveAccepts, r.bestexAccepts ?? ""].join(",")))
  .join("\n");
writeFileSync(join(ROOT, "runs/tape-latest.csv"), csv + "\n");
const md = [
  `# Mainnet tape (${capturedAt})`,
  "",
  summary,
  "",
  "| Pair | Size | Oracle fair out | Venue | Quoted out | vs fair | min_out = 0 agent | Bestex (1% floor) |",
  "|---|---|---|---|---|---|---|---|",
  ...rows.map(
    (r) =>
      `| ${r.pair} | $${r.sizeUsd.toLocaleString()} | ${r.fairOut} | ${r.venue} | ${r.quoteOut ?? "no route"} | ${r.shortfallBps === null ? "—" : `${r.shortfallBps} bps`} | ${r.naiveAccepts ? "accepts" : "—"} | ${r.bestexAccepts === null ? "—" : r.bestexAccepts ? "accepts" : "**refuses**"} |`,
  ),
  "",
  `Fair value sources: ${tape.sources}.`,
  "",
  "Oracle medians: " +
    Object.entries(fairs)
      .map(([k, v]) => `${k} ${v.median.toFixed(6)} (spread ${v.spreadBps} bps, ${v.sources.length} sources)`)
      .join(" · "),
  "",
  "Regenerate with `pnpm tape` (read-only: simulations and Horizon queries, no transactions).",
].join("\n");
writeFileSync(join(ROOT, "docs/mainnet-tape.md"), md + "\n");
console.log(md);
