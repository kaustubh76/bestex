/**
 * The on-chain TCA tape: every Bestex fill emits a `receipt` event from the
 * executor (topics: "receipt", account). Anyone can rebuild an account's
 * best-execution statement from public RPC data.
 */
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { classifyFailure, type ErrorInfo, type Role } from "./errors.js";
import { explainReceipt, fmt, type TokenBook } from "./explain.js";
import { decodeContractEvent, type Chain } from "./tx.js";
import { decodeReceipt, type Receipt } from "./types.js";

export interface ReceiptRecord {
  receipt: Receipt;
  txHash: string;
  ledger: number;
  closedAt: string;
}

/** RPCs scan a bounded ledger window per getEvents call, so walk the retention window explicitly. */
const WINDOW = 10_000;
/** ~7 days of ledgers: the default event retention of Stellar RPC. */
const RETENTION = 120_000;

/** All receipts for `account` still inside the RPC's event retention window. */
export async function fetchReceipts(chain: Chain, executor: string, account: string, lookbackLedgers = RETENTION): Promise<ReceiptRecord[]> {
  const latest = await chain.latestLedger();
  const filters = [
    {
      type: "contract" as const,
      contractIds: [executor],
      topics: [[xdr.ScVal.scvSymbol("receipt").toXDR("base64"), Address.fromString(account).toScVal().toXDR("base64")]],
    },
  ];
  const out: ReceiptRecord[] = [];
  let start = Math.max(2, latest - lookbackLedgers);
  while (start <= latest) {
    const end = Math.min(start + WINDOW, latest + 1);
    let page;
    try {
      page = await chain.server.getEvents({ filters, startLedger: start, endLedger: end, limit: 200 });
    } catch (e: any) {
      // "startLedger must be between the oldest ledger …": clamp to what the RPC still has.
      const oldest = Number(String(e?.message ?? e?.error?.message ?? "").match(/between (\d+)/)?.[1]);
      if (Number.isFinite(oldest) && oldest > start) {
        start = oldest;
        continue;
      }
      throw new Error(`getEvents failed: ${e?.message ?? JSON.stringify(e)}`);
    }
    for (;;) {
      for (const ev of page.events) {
        const v: any = scValToNative(ev.value);
        out.push({ receipt: decodeReceipt(v.receipt ?? v), txHash: ev.txHash, ledger: ev.ledger, closedAt: ev.ledgerClosedAt });
      }
      if (page.events.length < 200) break;
      page = await chain.server.getEvents({ filters, cursor: page.cursor, limit: 200 });
    }
    start = end;
  }
  return out;
}

export interface Statement {
  account: string;
  fills: number;
  notionalIn: Record<string, string>;
  avgVsFairBps: number | null;
  worstVsFairBps: number | null;
  avgImprovementBps: number | null;
  venues: Record<string, number>;
  proposals: Record<string, number>;
  receipts: ReceiptRecord[];
}

export function summarize(account: string, receipts: ReceiptRecord[], tokens: TokenBook): Statement {
  const notional: Record<string, bigint> = {};
  const venues: Record<string, number> = {};
  const proposals: Record<string, number> = {};
  let vsFair = 0, vsFairN = 0, worst: number | null = null, impr = 0, imprN = 0;
  for (const { receipt: r } of receipts) {
    notional[r.tokenIn] = (notional[r.tokenIn] ?? 0n) + r.amountIn;
    venues[r.venue] = (venues[r.venue] ?? 0) + 1;
    if (r.proposalVerdict !== "none") proposals[r.proposalVerdict] = (proposals[r.proposalVerdict] ?? 0) + 1;
    if (r.fairOut > 0n) {
      vsFair += r.vsFairBps;
      vsFairN++;
      worst = worst === null ? r.vsFairBps : Math.min(worst, r.vsFairBps);
    }
    if (r.secondOut > 0n || r.proposalVerdict === "used") {
      impr += r.improvementBps;
      imprN++;
    }
  }
  return {
    account,
    fills: receipts.length,
    notionalIn: Object.fromEntries(Object.entries(notional).map(([t, v]) => [tokens[t]?.symbol ?? t, fmt(v, tokens[t])])),
    avgVsFairBps: vsFairN ? Math.round((vsFair / vsFairN) * 10) / 10 : null,
    worstVsFairBps: worst,
    avgImprovementBps: imprN ? Math.round((impr / imprN) * 10) / 10 : null,
    venues,
    proposals,
    receipts,
  };
}

export type TxExplanation =
  | { status: "filled"; receipt: Receipt; text: string }
  | { status: "rejected"; reason: ErrorInfo | null; result: string; text: string }
  | { status: "other"; text: string };

/** Explains any transaction hash: a Bestex fill (receipt) or a refusal recorded in the ledger. */
export async function explainTx(chain: Chain, hash: string, tokens: TokenBook, roles: Record<string, Role> = {}): Promise<TxExplanation> {
  const tx: any = await chain.server.getTransaction(hash);
  if (tx.status === "NOT_FOUND") return { status: "other", text: `Transaction ${hash} is not known to this RPC (outside its retention window, or not submitted).` };
  if (tx.status === "SUCCESS") {
    for (const ev of (tx.events?.contractEventsXdr ?? []).flat()) {
      const e = decodeContractEvent(ev);
      if (e.topics[0] === "receipt") {
        const r = decodeReceipt((e.data as any).receipt ?? e.data);
        return { status: "filled", receipt: r, text: explainReceipt(r, tokens) };
      }
    }
    return { status: "other", text: "Successful transaction without a Bestex receipt (not an executor fill)." };
  }
  const diags = (tx.diagnosticEventsXdr ?? []).map((d: any) => {
    try {
      const e = decodeContractEvent(d.event);
      return JSON.stringify({ c: e.contract, t: e.topics, d: e.data }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    } catch {
      return "";
    }
  });
  const reason = classifyFailure("", diags, roles);
  const result = JSON.stringify(tx.resultXdr?.result?.results?.[0] ?? {}).match(/"invoke_host_function":"(\w+)"/)?.[1] ?? "failed";
  return {
    status: "rejected",
    reason,
    result,
    text: reason
      ? `Rejected on-chain (${result}) by the ${reason.source}: ${reason.name} — ${reason.meaning}. The transaction is recorded as failed in ledger ${tx.ledger}; no funds moved.`
      : `Failed on-chain (${result}); no Bestex reason could be decoded.`,
  };
}
