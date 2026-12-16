/** P4 spike: a poisoned intent rejected *on-chain* (failed tx with a hash). */
import { Address } from "@stellar/stellar-sdk";
import { BestexClient, classifyFailure, intentScVal, proposalScVal, txUrl } from "@bestex/sdk";
import { toUnits } from "../lib/assets.js";
import { log, runtime } from "../lib/context.js";
import { loadDeployment } from "../lib/deployment.js";
import { bestexRef, roles } from "../lib/wallets.js";

const { chain, k } = runtime();
const d = loadDeployment();
const ref = bestexRef(d, d.wallets.B, k.agentB);
const client = new BestexClient(chain, k.feeB);
const honest = await client.buildIntent(ref, { tokenIn: d.tokens.tUSDC.sac, tokenOut: d.tokens.tBTC.sac, amountIn: toUnits(500) });
const poisoned = { ...honest, minOut: 0n };
const call = (i: typeof honest) => ({
  source: k.feeB, contract: d.contracts.executor, fn: "convert",
  args: [Address.fromString(ref.account).toScVal(), intentScVal(i), proposalScVal(null)],
  smartAccounts: [{ account: ref.account, signers: [ref.agent], ruleFor: () => ref.ruleId }],
});
const r = await chain.submitRejected(call(poisoned), call(honest));
const why = classifyFailure(r.simulation.raw, r.simulation.diagnostics, roles(d));
log("rejected", txUrl(chain.net, r.hash), "ledger", r.ledger, "→", why?.name);
const tx = await chain.server.getTransaction(r.hash);
log("ledger", "status", tx.status);
