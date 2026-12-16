#!/usr/bin/env tsx
import { parseArgs } from "node:util";
import { toUnits } from "./lib/assets.js";

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    "self-venue1": { type: "boolean" },
    "min-out": { type: "string" },
    reverse: { type: "boolean" },
  },
});
const [cmd, ...rest] = positionals;

switch (cmd) {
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
  case "rogue": {
    const { rogue } = await import("./commands/rogue.js");
    await rogue();
    break;
  }
  default:
    console.log(`usage: pnpm lab <deploy [--self-venue1] | owner | convert [amount] [--min-out X] [--reverse] | rogue>`);
    process.exitCode = cmd ? 1 : 0;
}
