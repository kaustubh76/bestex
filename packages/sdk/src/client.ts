/**
 * BestexClient — what an agent framework (or the MCP server) calls.
 *
 *   quote()   : oracle fair value + floor (from the account's own policy) and
 *               every owner-set venue's on-chain quote (from the executor).
 *   convert() : builds the intent (min_out = max(best × (1 − tol), floor)),
 *               signs it as the smart account with the agent key, simulates in
 *               enforcing mode, submits, decodes the receipt — or throws a
 *               BestexRefusal carrying the precise on-chain reason.
 */
import { Address, Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import { BestexRefusal, classifyFailure, type Role } from "./errors.js";
import { decodeFairQuote, type FairQuote } from "./policy.js";
import type { ExternalEd25519 } from "./smart-account.js";
import { Chain, SimulationFailed } from "./tx.js";
import {
  decodeReceipt,
  decodeVenueQuotes,
  intentScVal,
  proposalScVal,
  type Intent,
  type Proposal,
  type Receipt,
  type VenueQuote,
} from "./types.js";

export interface BestexAccountRef {
  account: string;
  /** Optional contract → role map for precise error attribution (tokens, pools). */
  roles?: Record<string, Role>;
  executor: string;
  policy: string;
  /** Context-rule id of the agent's intent-only rule. */
  ruleId: number;
  agent: ExternalEd25519;
}

export interface QuoteResult {
  fair: FairQuote;
  venues: VenueQuote[];
  best: VenueQuote | null;
  /** max(best × (1 − tol), policy floor) */
  recommendedMinOut: bigint;
  toleranceBps: number;
}

export interface ConvertParams {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  /** Defaults to `recommendedMinOut` from a fresh quote. */
  minOut?: bigint;
  /** Seconds from now (policy allows ≤ its `max_deadline_s`). */
  deadlineS?: number;
  proposal?: Proposal | null;
}

export interface ConvertResult {
  hash: string;
  receipt: Receipt;
  intent: Intent;
  feeCharged: bigint;
}

const A = (a: string) => Address.fromString(a).toScVal();

export class BestexClient {
  constructor(
    readonly chain: Chain,
    readonly feePayer: Keypair,
    readonly toleranceBps = 25,
  ) {}

  async quote(ref: BestexAccountRef, tokenIn: string, tokenOut: string, amountIn: bigint): Promise<QuoteResult> {
    const amt = nativeToScVal(amountIn, { type: "i128" });
    let fairRaw: unknown, venuesRaw: unknown;
    try {
      [fairRaw, venuesRaw] = await Promise.all([
        this.chain.read(ref.policy, "quote", [A(ref.account), nativeToScVal(ref.ruleId, { type: "u32" }), A(tokenIn), A(tokenOut), amt]),
        this.chain.read(ref.executor, "quote", [A(ref.account), A(tokenIn), A(tokenOut), amt]),
      ]);
    } catch (e) {
      // e.g. E_ORACLE_STALE / E_ORACLE_DISAGREE / E_PAIR straight from the policy's view.
      throw toRefusal(e, rolesOf(ref));
    }
    const fair = decodeFairQuote(fairRaw);
    const venues = decodeVenueQuotes(venuesRaw as any[]).sort((a, b) => (b.out > a.out ? 1 : b.out < a.out ? -1 : 0));
    const best = venues[0] ?? null;
    const tolerated = best ? (best.out * BigInt(10_000 - this.toleranceBps)) / 10_000n : 0n;
    return {
      fair,
      venues,
      best,
      recommendedMinOut: tolerated > fair.floorOut ? tolerated : fair.floorOut,
      toleranceBps: this.toleranceBps,
    };
  }

  async nextNonce(ref: BestexAccountRef): Promise<bigint> {
    return BigInt((await this.chain.read(ref.executor, "last_nonce", [A(ref.account)])) as bigint) + 1n;
  }

  async buildIntent(ref: BestexAccountRef, p: ConvertParams): Promise<Intent> {
    const minOut = p.minOut ?? (await this.quote(ref, p.tokenIn, p.tokenOut, p.amountIn)).recommendedMinOut;
    return {
      tokenIn: p.tokenIn,
      tokenOut: p.tokenOut,
      amountIn: p.amountIn,
      minOut,
      deadline: BigInt(Math.floor(Date.now() / 1000) + (p.deadlineS ?? 60)),
      nonce: await this.nextNonce(ref),
    };
  }

  /** Signs and submits. Throws BestexRefusal with the on-chain reason on refusal. */
  async convert(ref: BestexAccountRef, p: ConvertParams): Promise<ConvertResult> {
    const intent = await this.buildIntent(ref, p);
    return this.submitIntent(ref, intent, p.proposal ?? null);
  }

  async submitIntent(ref: BestexAccountRef, intent: Intent, proposal: Proposal | null): Promise<ConvertResult> {
    try {
      const res = await this.chain.invoke({
        source: this.feePayer,
        contract: ref.executor,
        fn: "convert",
        args: [A(ref.account), intentScVal(intent), proposalScVal(proposal)],
        smartAccounts: [{ account: ref.account, signers: [ref.agent], ruleFor: () => ref.ruleId }],
      });
      return { hash: res.hash, receipt: decodeReceipt(res.returnValue), intent, feeCharged: res.feeCharged };
    } catch (e) {
      // Recording simulation skips __check_auth, so a failure there is the
      // executor's view. On-chain the account's policy runs first; ask it.
      if (e instanceof SimulationFailed && e.phase === "record") {
        try {
          await this.check(ref, intent);
        } catch (policyRefusal) {
          if (policyRefusal instanceof BestexRefusal && policyRefusal.info?.source === "policy") throw policyRefusal;
        }
      }
      throw toRefusal(e, rolesOf(ref));
    }
  }

  /** Dry-run of the policy's checks (no signature, no fee). */
  async check(ref: BestexAccountRef, intent: Intent): Promise<FairQuote> {
    try {
      return decodeFairQuote(
        await this.chain.read(ref.policy, "check", [A(ref.account), nativeToScVal(ref.ruleId, { type: "u32" }), intentScVal(intent)]),
      );
    } catch (e) {
      throw toRefusal(e, rolesOf(ref));
    }
  }
}

export const rolesOf = (ref: BestexAccountRef): Record<string, Role> => ({
  ...(ref.roles ?? {}),
  [ref.policy]: "policy",
  [ref.executor]: "executor",
  [ref.account]: "account",
});

export function toRefusal(e: unknown, roles: Record<string, Role> = {}): unknown {
  if (e instanceof SimulationFailed) {
    return new BestexRefusal(classifyFailure(e.raw, e.diagnostics, roles), e.raw, e.phase);
  }
  return e;
}
