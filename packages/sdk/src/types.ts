/** Encoders for Bestex contract types (keys sorted: host requirement for contracttype structs). */
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const addr = (a: string) => Address.fromString(a).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: "i128" });
const u64 = (n: bigint | number) => nativeToScVal(BigInt(n), { type: "u64" });
export const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(
    Object.keys(fields)
      .sort()
      .map((k) => new xdr.ScMapEntry({ key: sym(k), val: fields[k]! })),
  );

export interface Intent {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  minOut: bigint;
  /** Ledger timestamp, seconds. */
  deadline: bigint;
  nonce: bigint;
}

export interface Proposal {
  path: string[];
  pools: string[];
  quotedOut: bigint;
}

export const intentScVal = (i: Intent) =>
  struct({
    amount_in: i128(i.amountIn),
    deadline: u64(i.deadline),
    min_out: i128(i.minOut),
    nonce: u64(i.nonce),
    token_in: addr(i.tokenIn),
    token_out: addr(i.tokenOut),
  });

export const proposalScVal = (p?: Proposal | null) =>
  p
    ? struct({
        path: xdr.ScVal.scvVec(p.path.map(addr)),
        pools: xdr.ScVal.scvVec(p.pools.map(addr)),
        quoted_out: i128(p.quotedOut),
      })
    : xdr.ScVal.scvVoid();

export interface VenueInput {
  label: string;
  pool: string;
}

export const venuesScVal = (v: VenueInput[]) =>
  xdr.ScVal.scvVec(v.map((x) => struct({ label: sym(x.label), pool: addr(x.pool) })));

export const fairSourceScVal = (f: { policy: string; ruleId: number } | null) =>
  f
    ? xdr.ScVal.scvVec([sym("Policy"), struct({ policy: addr(f.policy), rule_id: xdr.ScVal.scvU32(f.ruleId) })])
    : xdr.ScVal.scvVec([sym("None")]);

export const ProposalVerdict = ["none", "used", "malformed", "not_in_venue_set", "not_better"] as const;

export interface Receipt {
  account: string;
  nonce: bigint;
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  minOut: bigint;
  received: bigint;
  venue: string;
  bestOut: bigint;
  secondOut: bigint;
  proposalVerdict: (typeof ProposalVerdict)[number];
  proposalOut: bigint;
  improvementBps: number;
  fairOut: bigint;
  vsFairBps: number;
}

export function decodeReceipt(r: any): Receipt {
  return {
    account: String(r.account),
    nonce: BigInt(r.nonce),
    tokenIn: String(r.token_in),
    tokenOut: String(r.token_out),
    amountIn: BigInt(r.amount_in),
    minOut: BigInt(r.min_out),
    received: BigInt(r.received),
    venue: String(r.venue),
    bestOut: BigInt(r.best_out),
    secondOut: BigInt(r.second_out),
    proposalVerdict: ProposalVerdict[Number(r.proposal_verdict)] ?? "none",
    proposalOut: BigInt(r.proposal_out),
    improvementBps: Number(r.improvement_bps),
    fairOut: BigInt(r.fair_out),
    vsFairBps: Number(r.vs_fair_bps),
  };
}

export interface VenueQuote {
  label: string;
  pool: string;
  out: bigint;
}

export const decodeVenueQuotes = (v: any[]): VenueQuote[] =>
  (v ?? []).map((q) => ({ label: String(q.label), pool: String(q.pool), out: BigInt(q.out) }));
