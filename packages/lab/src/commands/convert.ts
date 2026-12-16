/** `pnpm lab convert <tUSDC amount>` — an honest conversion by Wallet B's agent. */
import { BestexClient, BestexRefusal, explainReceipt, explainRefusal, fmt, txUrl } from "@bestex/sdk";
import { toUnits } from "../lib/assets.js";
import { log, runtime } from "../lib/context.js";
import { loadDeployment } from "../lib/deployment.js";
import { bestexRef } from "../lib/wallets.js";
import { tokenBook } from "../lib/tokens.js";

export async function convert(amount: string, opts: { minOut?: bigint; reverse?: boolean } = {}) {
  const { chain, k } = runtime();
  const d = loadDeployment();
  const client = new BestexClient(chain, k.feeB);
  const ref = bestexRef(d, d.wallets.B, k.agentB);
  const [tin, tout] = opts.reverse ? [d.tokens.tBTC.sac, d.tokens.tUSDC.sac] : [d.tokens.tUSDC.sac, d.tokens.tBTC.sac];
  const book = tokenBook(d);
  const amountIn = toUnits(amount);

  const q = await client.quote(ref, tin, tout, amountIn);
  log("quote", `fair ${fmt(q.fair.fairOut, book[tout])} · floor ${fmt(q.fair.floorOut, book[tout])} · ${q.fair.freshSources} fresh sources, spread ${q.fair.devBps} bps`);
  for (const v of q.venues) log("quote", `  ${v.label.padEnd(11)} ${fmt(v.out, book[tout])}`);
  log("quote", `min_out → ${fmt(opts.minOut ?? q.recommendedMinOut, book[tout])}`);

  const intent = await client.buildIntent(ref, { tokenIn: tin, tokenOut: tout, amountIn, minOut: opts.minOut ?? q.recommendedMinOut });
  try {
    const r = await client.submitIntent(ref, intent, null);
    log("fill", txUrl(chain.net, r.hash));
    log("fill", explainReceipt(r.receipt, book));
    return r;
  } catch (e) {
    if (e instanceof BestexRefusal) {
      log("refused", explainRefusal(e, { intent, fair: q.fair, tokens: book }));
      return e;
    }
    throw e;
  }
}
