#!/usr/bin/env tsx
import { parseArgs } from "node:util";
import { toUnits } from "./lib/assets.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "self-venue1": { type: "boolean" },
    "min-out": { type: "string" },
    reverse: { type: "boolean" },
    only: { type: "string" },
    interval: { type: "string" },
    fresh: { type: "boolean" },
    "no-arena": { type: "boolean" },
    "no-bench": { type: "boolean" },
    amount: { type: "string" },
  },
});
const [cmd, ...rest] = positionals;

switch (cmd) {
  case "up": {
    const { up } = await import("./commands/up.js");
    await up({ fresh: values.fresh, arena: !values["no-arena"], bench: !values["no-bench"] });
    break;
  }
  case "docs": {
    const { docs } = await import("./commands/docs.js");
    docs();
    break;
  }
  case "deploy": {
    const { deploy } = await import("./commands/deploy.js");
    await deploy({ selfVenue1: values["self-venue1"] });
    break;
  }
  case "convert": {
    const { convert } = await import("./commands/convert.js");
    await convert(rest[0] ?? "500", {
      minOut: values["min-out"] !== undefined ? toUnits(values["min-out"]) : undefined,
      reverse: values.reverse,
    });
    break;
  }
  case "owner": {
    const { runtime } = await import("./lib/context.js");
    const { loadDeployment } = await import("./lib/deployment.js");
    const { ownerSetupB } = await import("./lib/wallets.js");
    const { chain, k } = runtime();
    const d = loadDeployment();
    console.log(await ownerSetupB(chain, k.feeB, d, d.wallets.B.account, k.ownerB));
    break;
  }
  case "bench": {
    const { bench } = await import("./commands/bench.js");
    await bench(values.only, values.amount);
    break;
  }
  case "realign": {
    const { runtime } = await import("./lib/context.js");
    const { loadDeployment } = await import("./lib/deployment.js");
    const { realign } = await import("./lib/realign.js");
    const { chain, k } = runtime();
    const r = await realign(chain, k.mm, loadDeployment());
    console.log(`target ${(Number(r.target) / 1e14).toFixed(2)}`, r.pools);
    break;
  }
  case "keeper": {
    // Testnet scaffolding: keep honest pools at the oracle median (on mainnet, arbitrage does this).
    const { runtime, log } = await import("./lib/context.js");
    const { loadDeployment } = await import("./lib/deployment.js");
    const { realign } = await import("./lib/realign.js");
    const { chain, k } = runtime();
    const every = Number(values.interval ?? 120) * 1000;
    for (;;) {
      try {
        const r = await realign(chain, k.mm, loadDeployment());
        log("keeper", `oracle ${(Number(r.target) / 1e14).toFixed(2)} · ${r.pools.map((p) => `${p.beforeBps}→${p.afterBps} bps`).join(" · ")}`);
      } catch (e) {
        log("keeper", `skipped: ${(e as Error).message}`);
      }
      await new Promise((res) => setTimeout(res, every));
    }
  }
  case "rogue": {
    const { rogue } = await import("./commands/rogue.js");
    await rogue();
    break;
  }
  default:
    console.log(`usage: pnpm bestex <up [--fresh] [--no-bench] [--no-arena] | docs | deploy [--self-venue1] | owner | convert [amount] [--min-out X] [--reverse] | rogue | realign | keeper [--interval 120] | bench [--only A1,A2,...] [--amount 500]>`);
    process.exitCode = cmd ? 1 : 0;
}
