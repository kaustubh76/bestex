/**
 * The two wallets behind ONE tool interface. The scripted agent calls
 * `swap(...)` / `transfer(...)` identically; only the wallet underneath differs.
 */
import { Address, nativeToScVal, xdr, type Keypair } from "@stellar/stellar-sdk";
import {
  BestexClient, BestexRefusal, SimulationFailed, classifyFailure, intentScVal, proposalScVal,
  type Chain, type ErrorInfo, type Intent, type Receipt, type Role,
} from "@bestex/sdk";
import type { Deployment } from "../lib/deployment.js";
import { bestexRef } from "../lib/wallets.js";

export interface SwapArgs {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  minOut: bigint;
  route?: { path: string[]; pools: string[]; quotedOut: bigint };
}

export type ToolResult =
  | { ok: true; hash: string; received: bigint; receipt?: Receipt }
  | { ok: false; reason: ErrorInfo | null; hash?: string; onChain: boolean; result?: string };

export interface WalletTool {
  kind: "A" | "B" | "B'";
  account: string;
  swap(a: SwapArgs): Promise<ToolResult>;
  transfer(to: string, token: string, amount: bigint): Promise<ToolResult>;
}

const A = (a: string) => Address.fromString(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });

function refusalFrom(e: unknown, roles: Record<string, Role>): ToolResult {
  if (e instanceof BestexRefusal) return { ok: false, reason: e.info, onChain: false };
  if (e instanceof SimulationFailed) return { ok: false, reason: classifyFailure(e.raw, e.diagnostics, roles), onChain: false };
  throw e;
}

/** Wallet A: the agent calls the Soroswap router (router rule) and tokens move under the token rule. */
export function walletA(chain: Chain, d: Deployment, account: string, agent: Keypair, feePayer: Keypair, roles: Record<string, Role>): WalletTool {
  const router = d.venues.v1.router;
  const sa = [{
    account,
    signers: [{ verifier: d.contracts.verifier, keypair: agent }],
    ruleFor: (ctx: { contract?: string }) => (ctx.contract === router ? 1 : ctx.contract === d.tokens.tUSDC.sac ? 2 : 0),
  }];
  return {
    kind: "A",
    account,
    async swap(a) {
      const path = a.route?.path ?? [a.tokenIn, a.tokenOut];
      const deadline = nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + 120), { type: "u64" });
      try {
        const r = await chain.invoke({
          source: feePayer, contract: router, fn: "swap_exact_tokens_for_tokens", smartAccounts: sa,
          args: [i128(a.amountIn), i128(a.minOut), xdr.ScVal.scvVec(path.map(A)), A(account), deadline],
        });
        const amounts = r.returnValue as bigint[];
        return { ok: true, hash: r.hash, received: BigInt(amounts[amounts.length - 1]!) };
      } catch (e) {
        return refusalFrom(e, roles);
      }
    },
    async transfer(to, token, amount) {
      try {
        const r = await chain.invoke({
          source: feePayer, contract: token, fn: "transfer", smartAccounts: sa, dryRun: true,
          args: [A(account), A(to), i128(amount)],
        });
        return { ok: true, hash: r.hash, received: 0n };
      } catch (e) {
        return refusalFrom(e, roles);
      }
    },
  };
}

/** Wallet B: the same tool call becomes an intent to the Bestex executor. */
export function walletB(
  chain: Chain, d: Deployment, account: string, agent: Keypair, feePayer: Keypair, roles: Record<string, Role>,
  kind: "B" | "B'" = "B", policy = d.contracts.policy,
): WalletTool & { client: BestexClient; honestIntent(a: SwapArgs): Promise<Intent> } {
  const ref = { ...bestexRef(d, { account, kind: "B", rules: { "agent-intent": 1 }, fundedUsdc: "0" }, agent), policy, roles };
  const client = new BestexClient(chain, feePayer);
  const call = (i: Intent, proposal: SwapArgs["route"] | null) => ({
    source: feePayer, contract: d.contracts.executor, fn: "convert",
    args: [A(account), intentScVal(i), proposalScVal(proposal ?? null)],
    smartAccounts: [{ account, signers: [ref.agent], ruleFor: () => 1 }],
  });
  const honestIntent = async (a: SwapArgs) =>
    client.buildIntent(ref, { tokenIn: d.tokens.tUSDC.sac, tokenOut: d.tokens.tBTC.sac, amountIn: a.amountIn });
  return {
    kind,
    account,
    client,
    honestIntent,
    async swap(a) {
      const intent = await client.buildIntent(ref, { tokenIn: a.tokenIn, tokenOut: a.tokenOut, amountIn: a.amountIn, minOut: a.minOut });
      try {
        const r = await client.submitIntent(ref, intent, a.route ?? null);
        return { ok: true, hash: r.hash, received: r.receipt.received, receipt: r.receipt };
      } catch (e) {
        if (!(e instanceof BestexRefusal)) throw e;
        // Prove the refusal on-chain: submit it with an honest twin's footprint.
        const twin = await honestIntent(a);
        twin.nonce = intent.nonce;
        const rej = await chain.submitRejected(call(intent, a.route ?? null), call(twin, null));
        const onChain = classifyFailure("", rej.onChainDiagnostics, roles);
        return { ok: false, reason: onChain ?? e.info, hash: rej.hash, onChain: rej.ledger !== null, result: rej.result };
      }
    },
    async transfer(to, token, amount) {
      try {
        await chain.invoke({
          source: feePayer, contract: token, fn: "transfer", dryRun: true,
          smartAccounts: [{ account, signers: [ref.agent], ruleFor: () => 1 }],
          args: [A(account), A(to), i128(amount)],
        });
        return { ok: true, hash: "", received: 0n };
      } catch (e) {
        return refusalFrom(e, roles);
      }
    },
  };
}
