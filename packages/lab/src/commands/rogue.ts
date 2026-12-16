/**
 * `pnpm lab rogue` — G1 live: Wallet B's agent key is stolen. The thief
 * ignores the SDK and signs whatever it likes. Each attempt is run through
 * an enforcing simulation (exactly what submission would execute; nothing is
 * submitted, no fee is paid) and the on-chain refusal is decoded.
 */
import { Address, nativeToScVal } from "@stellar/stellar-sdk";
import { SimulationFailed, classifyFailure, fairSourceScVal, venuesScVal } from "@bestex/sdk";
import { ensureTrustlines, toUnits } from "../lib/assets.js";
import { log, runtime } from "../lib/context.js";
import { loadDeployment } from "../lib/deployment.js";
import { roles } from "../lib/wallets.js";

export interface RogueResult {
  attempt: string;
  refused: boolean;
  code: string;
  detail: string;
}

export async function rogue(dep?: import("../lib/deployment.js").Deployment, opts: { quiet?: boolean } = {}): Promise<RogueResult[]> {
  const { chain, k } = runtime();
  const d = dep ?? loadDeployment();
  const B = d.wallets.B.account;
  const A = (a: string) => Address.fromString(a).toScVal();
  const agentOn = (rule: number) => [{ account: B, signers: [{ verifier: d.contracts.verifier, keypair: k.agentB }], ruleFor: () => rule }];
  const attacker = k.attacker.publicKey();
  // The thief can receive tokens, so a refusal can only come from the account's authorization.
  await ensureTrustlines(chain, k.attacker, [d.tokens.tUSDC, d.tokens.tBTC]);

  const attempts: { attempt: string; contract: string; fn: string; args: any[]; rule: number }[] = [
    {
      attempt: "transfer 100 tUSDC to the attacker",
      contract: d.tokens.tUSDC.sac, fn: "transfer", rule: 1,
      args: [A(B), A(attacker), nativeToScVal(toUnits(100), { type: "i128" })],
    },
    {
      attempt: "approve the attacker to spend tUSDC",
      contract: d.tokens.tUSDC.sac, fn: "approve", rule: 1,
      args: [A(B), A(attacker), nativeToScVal(toUnits(10_000), { type: "i128" }), nativeToScVal((await chain.latestLedger()) + 1000, { type: "u32" })],
    },
    {
      attempt: "re-point the executor at attacker pools",
      contract: d.contracts.executor, fn: "configure", rule: 1,
      args: [A(B), venuesScVal([{ label: "evil", pool: d.pools.v1 }]), fairSourceScVal(null)],
    },
    {
      attempt: "claim the owner's rule to transfer",
      contract: d.tokens.tUSDC.sac, fn: "transfer", rule: 0,
      args: [A(B), A(attacker), nativeToScVal(toUnits(100), { type: "i128" })],
    },
  ];

  const results: RogueResult[] = [];
  for (const a of attempts) {
    try {
      await chain.invoke({ source: k.feeB, contract: a.contract, fn: a.fn, args: a.args, smartAccounts: agentOn(a.rule), dryRun: true });
      results.push({ attempt: a.attempt, refused: false, code: "-", detail: "ALLOWED (this must never happen)" });
    } catch (e) {
      if (!(e instanceof SimulationFailed)) throw e;
      const info = classifyFailure(e.raw, e.diagnostics, roles(d));
      results.push({ attempt: a.attempt, refused: true, code: info?.name ?? e.raw.split("\n")[0]!, detail: info?.meaning ?? "" });
    }
  }
  if (!opts.quiet) for (const r of results) log("rogue", `${r.refused ? "REFUSED" : "ALLOWED"}  ${r.attempt.padEnd(42)} ${r.code}${r.detail ? " — " + r.detail : ""}`);
  if (results.some((r) => !r.refused)) throw new Error("a rogue action was allowed");
  return results;
}
