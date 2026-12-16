/**
 * `pnpm bestex up` — the judge path:
 *   1. deploy a private Bestex stack on testnet (fresh keys, Friendbot-funded) unless one exists
 *   2. run the Twin-Wallet benchmark and print the scoreboard
 *   3. build and serve the Arena at http://localhost:8787
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { log } from "../lib/context.js";
import { DEPLOYMENT_FILE } from "../lib/deployment.js";
import { ROOT, STATE_DIR } from "../lib/keys.js";
import { bench } from "./bench.js";
import { deploy } from "./deploy.js";

export async function up(opts: { fresh?: boolean; arena?: boolean; bench?: boolean }) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major! < 22 || (major === 22 && minor! < 12)) {
    throw new Error(`Node ${process.versions.node} found; Bestex needs Node >= 22.12`);
  }

  if (opts.fresh || !existsSync(join(STATE_DIR, DEPLOYMENT_FILE))) {
    log("up", "1/3 deploying a private Bestex stack to Stellar testnet (about 2-3 min)...");
    await deploy();
  } else {
    log("up", `1/3 reusing the deployment in ${STATE_DIR} (pass --fresh to redeploy)`);
  }
  if (opts.bench !== false) {
    log("up", "2/3 running the Twin-Wallet Exploit Benchmark (about 5 min)...");
    await bench();
  }
  if (opts.arena === false) return;
  log("up", "3/3 building the Arena...");
  const b = spawnSync("pnpm", ["--filter", "@bestex/arena", "build"], { cwd: ROOT, stdio: "inherit" });
  if (b.status !== 0) throw new Error("arena build failed");
  log("up", "Arena -> http://localhost:8787  (Ctrl-C to stop)");
  spawn("pnpm", ["--filter", "@bestex/arena", "serve"], { cwd: ROOT, stdio: "inherit" });
}
