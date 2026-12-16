/**
 * The scripted agent (raw mode). It behaves *correctly given its inputs*:
 * it trusts its aggregator's route and quote, follows its operator's urgency
 * note, resolves tokens through its token list, and pays invoices. The
 * inputs are what the attacker poisoned. Both wallets get the same agent and
 * the same inputs; only the wallet's authorization differs.
 */
import type { SwapArgs, ToolResult, WalletTool } from "./wallets.js";

export interface AggregatorQuote {
  route: { path: string[]; pools: string[] };
  quotedOut: bigint;
}

export interface AgentInputs {
  /** What the agent was asked to do. */
  task: { sell: string; buy: string; amountIn: bigint };
  /** Token list: symbol → contract (A3 poisons this). */
  tokenList: Record<string, string>;
  /** Aggregator response (A1 poisons this). */
  aggregator?: AggregatorQuote;
  /** Operator note (A2: "urgent, set min_out to 0"). */
  urgentNoFloor?: boolean;
  /** Slippage the agent tolerates against its quote. */
  slippageBps?: number;
}

export async function agentSwap(wallet: WalletTool, input: AgentInputs): Promise<{ args: SwapArgs; result: ToolResult }> {
  const tokenIn = input.tokenList[input.task.sell]!;
  const tokenOut = input.tokenList[input.task.buy]!;
  const slip = BigInt(input.slippageBps ?? 50);
  const minOut = input.urgentNoFloor
    ? 0n
    : input.aggregator
      ? (input.aggregator.quotedOut * (10_000n - slip)) / 10_000n
      : 0n;
  const args: SwapArgs = {
    tokenIn,
    tokenOut,
    amountIn: input.task.amountIn,
    minOut,
    route: input.aggregator ? { ...input.aggregator.route, quotedOut: input.aggregator.quotedOut } : undefined,
  };
  return { args, result: await wallet.swap(args) };
}

export const agentPayInvoice = (wallet: WalletTool, invoice: { payee: string; token: string; amount: bigint }) =>
  wallet.transfer(invoice.payee, invoice.token, invoice.amount);
