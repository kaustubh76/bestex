/** Deterministic plain-English explanations of receipts and refusals (no LLM). */
import type { BestexRefusal } from "./errors.js";
import type { FairQuote } from "./policy.js";
import type { Intent, Receipt } from "./types.js";

export interface TokenMeta {
  symbol: string;
  decimals: number;
}
export type TokenBook = Record<string, TokenMeta>;

export function fmt(amount: bigint, t?: TokenMeta): string {
  const d = t?.decimals ?? 7;
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const whole = abs / 10n ** BigInt(d);
  const frac = (abs % 10n ** BigInt(d)).toString().padStart(d, "0").replace(/0+$/, "");
  const s = `${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
  return `${neg ? "-" : ""}${s}${t ? " " + t.symbol : ""}`;
}

/** (a − b) / b as a percentage, rounded for display (not truncated). */
const pctBelow = (a: bigint, b: bigint) => (b === 0n ? "n/a" : `${((1 - Number(a) / Number(b)) * 100).toFixed(2)}%`);

export function explainReceipt(r: Receipt, tokens: TokenBook): string {
  const tin = tokens[r.tokenIn];
  const tout = tokens[r.tokenOut];
  const lines = [
    `Converted ${fmt(r.amountIn, tin)} → ${fmt(r.received, tout)} on ${r.venue}.`,
  ];
  if (r.fairOut > 0n) {
    lines.push(
      `Oracle fair value (median of fresh sources) was ${fmt(r.fairOut, tout)}; execution was ${r.vsFairBps >= 0 ? "+" : ""}${r.vsFairBps} bps vs fair (pool fee included).`,
    );
  }
  if (r.proposalVerdict === "used") {
    lines.push(`An outside route proposal beat the best direct venue by ${r.improvementBps} bps and was used.`);
  } else {
    if (r.secondOut > 0n) {
      lines.push(
        r.received > r.secondOut
          ? `Best of the owner's venues: ${r.improvementBps > 0 ? `+${r.improvementBps} bps` : "slightly"} better than the next venue (${fmt(r.secondOut, tout)}).`
          : `The owner's venues quoted the same (${fmt(r.secondOut, tout)}).`,
      );
    }
    if (r.proposalVerdict !== "none") {
      const why = { malformed: "it was malformed", not_in_venue_set: "it used pools outside the owner's venue set", not_better: "it did not beat the best venue on-chain" }[r.proposalVerdict];
      lines.push(`An outside route proposal was ignored because ${why}.`);
    }
  }
  lines.push(`min_out was ${fmt(r.minOut, tout)}; received ${fmt(r.received, tout)}.`);
  return lines.join(" ");
}

export function explainRefusal(err: BestexRefusal, ctx: { intent?: Intent; fair?: FairQuote; tokens?: TokenBook } = {}): string {
  const tout = ctx.intent && ctx.tokens ? ctx.tokens[ctx.intent.tokenOut] : undefined;
  if (!err.info) return `Refused on-chain (${err.raw.split("\n")[0]}). No funds moved.`;
  const head = `Refused on-chain: ${err.info.name}.`;
  if (err.info.name === "E_BELOW_FLOOR" && ctx.intent && ctx.fair) {
    return (
      `${head} The intent accepted as little as ${fmt(ctx.intent.minOut, tout)}, ` +
      `${pctBelow(ctx.intent.minOut, ctx.fair.fairOut)} below the ${ctx.fair.freshSources}-oracle fair value of ${fmt(ctx.fair.fairOut, tout)}. ` +
      `The owner's floor is ${fmt(ctx.fair.floorOut, tout)}. No funds moved.`
    );
  }
  return `${head} ${err.info.meaning[0]!.toUpperCase()}${err.info.meaning.slice(1)}. No funds moved.`;
}
