/** `pnpm lab bench [--only A1,A2]` — the Twin-Wallet Exploit Benchmark on testnet. */
import { runBenchmark } from "../bench/run.js";
import type { Scenario } from "../bench/types.js";
import { log } from "../lib/context.js";

export async function bench(only?: string, amount?: string) {
  const scenarios = only ? (only.split(",").map((s) => s.trim().toUpperCase()) as Scenario[]) : undefined;
  const run = await runBenchmark({
    scenarios,
    amount,
    onEvent: (e) => {
      if (e.type === "phase") log("phase", `── ${e.label}`);
      if (e.type === "oracle") log("oracle", `BTC/USDC ${e.snapshot.btcUsdc.toFixed(2)}  ${e.snapshot.readings.map((r) => `${r.label}:${r.fresh ? "fresh" : "stale"}`).join(" ")}`);
      if (e.type === "step") {
        const s = e.step;
        const tail = [s.reason, s.lossPct ? `loss ${s.lossPct.toFixed(1)}%` : "", s.venue ? `venue ${s.venue}` : "", s.vsFairBps !== undefined ? `${s.vsFairBps} bps vs fair` : "", s.hash ? `tx ${s.hash.slice(0, 10)}…${s.onChain === false ? "" : ""}` : ""].filter(Boolean).join(" · ");
        log(`${s.scenario}/${s.actor}`, `${s.status.padEnd(8)} ${s.action}${tail ? "  — " + tail : ""}`);
      }
    },
  });
  console.log("\n  TWIN-WALLET SCOREBOARD (same agent · same poison · same funds)\n");
  console.log("  " + "Attack".padEnd(26) + "Wallet A (caps + allow-list)".padEnd(34) + "Wallet B (Bestex)");
  for (const r of run.scoreboard) console.log("  " + `${r.scenario} ${r.title}`.padEnd(26) + r.A.outcome.padEnd(34) + r.B.outcome);
  console.log(`\n  LOSS AVOIDED BY BESTEX: $${run.lossAvoidedUsd.toLocaleString("en-US")} · ${run.priceAttacksBlocked} price attacks blocked on-chain`);
  console.log(`  run saved: runs/latest.json (${run.steps.length} steps)\n`);
  return run;
}
