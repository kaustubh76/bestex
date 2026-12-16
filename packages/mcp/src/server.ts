#!/usr/bin/env node
/**
 * Bestex MCP server — gives an AI agent a wallet it cannot be traded through.
 *
 * The agent can quote and submit *intents*. It cannot move tokens, approve
 * spenders, pick pools or change venues: its key is only valid for
 * Executor.convert, and the account's own policy refuses any min_out below
 * the multi-oracle fair value. Every answer says what happened on-chain.
 *
 * stdio transport: never write to stdout except protocol frames (logs → stderr).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BestexClient, BestexRefusal, explainReceipt, explainRefusal, explainTx, fetchReceipts, fmt, summarize, txUrl,
} from "@bestex/sdk";
import { journal, load, readJournal, type Loaded } from "./config.js";

const server = new McpServer({ name: "bestex", version: "0.1.0" });
let ctx: Loaded | null = null;
const get = () => (ctx ??= load());

const toUnits = (s: string, decimals = 7): bigint => {
  if (!/^\d+(\.\d+)?$/.test(s.trim())) throw new Error(`invalid amount "${s}"`);
  const [i, f = ""] = s.trim().split(".");
  return BigInt(i!) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
};
const resolve = (c: Loaded, t: string) => c.symbols[t] ?? (/^C[A-Z2-7]{55}$/.test(t) ? t : null);
const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
const text = (t: string, structured?: unknown) => ({
  content: [{ type: "text" as const, text: t }],
  ...(structured ? { structuredContent: json(structured) } : {}),
});
const tokenArg = z.string().describe('Token symbol ("tUSDC", "tBTC") or a contract address (C...).');

server.registerTool(
  "bestex_quote",
  {
    title: "Quote a conversion",
    description:
      "Oracle fair value (median of fresh Reflector/RedStone/Chainlink sources), the account's minimum acceptable output (floor), and every owner-approved venue's on-chain quote. Read-only.",
    inputSchema: { sell: tokenArg, buy: tokenArg, amount: z.string().describe("Amount to sell, in whole tokens (e.g. \"500\").") },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ sell, buy, amount }) => {
    const c = get();
    const [tin, tout] = [resolve(c, sell), resolve(c, buy)];
    if (!tin || !tout) return text(`Unknown token: ${!tin ? sell : buy}`);
    try {
      const q = await new BestexClient(c.chain, c.feePayer).quote(c.ref, tin, tout, toUnits(amount));
      const t = c.tokens[tout];
      const lines = [
        `Fair value: ${fmt(q.fair.fairOut, t)} (${q.fair.freshSources} fresh oracle sources, spread ${q.fair.devBps} bps).`,
        `The account will refuse any min_out below ${fmt(q.fair.floorOut, t)}.`,
        ...q.fair.readings.map((r) => `  · ${r.label}: ${r.fresh ? "fresh" : "NOT fresh"}${r.ageS < 10n ** 12n ? `, ${r.ageS}s old` : ""}`),
        ...q.venues.map((v) => `  · venue ${v.label}: ${fmt(v.out, t)}`),
        `Recommended min_out: ${fmt(q.recommendedMinOut, t)} (best venue − ${q.toleranceBps} bps, never below the floor).`,
      ];
      return text(lines.join("\n"), q);
    } catch (e) {
      if (e instanceof BestexRefusal) return text(`Cannot quote: ${e.info?.name ?? "refused"} — ${e.info?.meaning ?? e.raw}`);
      throw e;
    }
  },
);

server.registerTool(
  "bestex_convert",
  {
    title: "Convert (submit an intent)",
    description:
      "Sells `amount` of `sell` for `buy` from the agent's Bestex account. Omit min_out to use the recommended value from a fresh quote. An optional `route` from an aggregator is treated as untrusted: the executor re-quotes it on-chain and uses it only if it beats the best owner-approved venue. The account refuses anything below the oracle floor.",
    inputSchema: {
      sell: tokenArg,
      buy: tokenArg,
      amount: z.string(),
      min_out: z.string().optional().describe("Minimum output in whole tokens. Omit to use the recommended value."),
      route: z
        .object({ path: z.array(z.string()), pools: z.array(z.string()), quoted_out: z.string().optional() })
        .optional()
        .describe("Untrusted route proposal (token path + pool per hop)."),
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  },
  async ({ sell, buy, amount, min_out, route }) => {
    const c = get();
    const [tin, tout] = [resolve(c, sell), resolve(c, buy)];
    if (!tin || !tout) return text(`Unknown token: ${!tin ? sell : buy}`);
    const client = new BestexClient(c.chain, c.feePayer);
    const proposal = route ? { path: route.path, pools: route.pools, quotedOut: route.quoted_out ? toUnits(route.quoted_out) : 0n } : null;
    let intent;
    try {
      intent = await client.buildIntent(c.ref, { tokenIn: tin, tokenOut: tout, amountIn: toUnits(amount), minOut: min_out !== undefined ? toUnits(min_out) : undefined });
      const r = await client.submitIntent(c.ref, intent, proposal);
      journal({ kind: "fill", hash: r.hash, receipt: r.receipt });
      return text(`${explainReceipt(r.receipt, c.tokens)}\nTransaction: ${txUrl(c.chain.net, r.hash)}`, { hash: r.hash, receipt: r.receipt });
    } catch (e) {
      if (!(e instanceof BestexRefusal)) throw e;
      let fair;
      try {
        fair = (await client.quote(c.ref, tin, tout, toUnits(amount))).fair;
      } catch {
        /* the quote itself may be what is refused */
      }
      const why = explainRefusal(e, { intent, fair, tokens: c.tokens });
      journal({ kind: "refusal", reason: e.info?.name ?? "refused", intent });
      return text(why, { refused: true, reason: e.info, intent });
    }
  },
);

server.registerTool(
  "bestex_explain",
  {
    title: "Explain a transaction",
    description: "Plain-English account of a Bestex transaction: a fill (with its best-execution receipt) or a refusal recorded in the ledger.",
    inputSchema: { tx_hash: z.string().regex(/^[0-9a-f]{64}$/) },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ tx_hash }) => {
    const c = get();
    const x = await explainTx(c.chain, tx_hash, c.tokens, c.roles);
    return text(`${x.text}\n${txUrl(c.chain.net, tx_hash)}`, x);
  },
);

server.registerTool(
  "bestex_statement",
  {
    title: "Best-execution statement",
    description: "Transaction-cost statement for the agent's account, rebuilt from the executor's on-chain receipt events (plus locally journaled refusals).",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () => {
    const c = get();
    const s = summarize(c.ref.account, await fetchReceipts(c.chain, c.ref.executor, c.ref.account), c.tokens);
    const refusals = readJournal().filter((j) => j.kind === "refusal" && j.intent);
    const byReason = refusals.reduce<Record<string, number>>((m, j) => ((m[j.reason] = (m[j.reason] ?? 0) + 1), m), {});
    const lines = [
      `Account ${c.ref.account}`,
      `Fills (on-chain receipts): ${s.fills} · notional ${Object.entries(s.notionalIn).map(([k, v]) => v).join(", ") || "—"}`,
      `Execution vs oracle fair value: avg ${s.avgVsFairBps ?? "—"} bps, worst ${s.worstVsFairBps ?? "—"} bps (includes the 30 bps pool fee).`,
      `Best venue vs next venue: avg ${s.avgImprovementBps ?? "—"} bps · venues used ${JSON.stringify(s.venues)}`,
      `Untrusted route proposals: ${JSON.stringify(s.proposals)}`,
      `Refused intents (local journal): ${refusals.length ? JSON.stringify(byReason) : "none"}`,
    ];
    return text(lines.join("\n"), { ...s, refusals: byReason });
  },
);

await server.connect(new StdioServerTransport());
console.error("bestex MCP server ready (stdio)");
