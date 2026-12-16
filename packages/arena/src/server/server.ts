/**
 * Bestex Arena server.
 *   GET  /api/state      deployment summary + last run + whether a run is live
 *   GET  /api/oracle     live oracle quorum (cached 20 s)
 *   POST /api/run        start the Twin-Wallet benchmark (one at a time)
 *   GET  /api/events     SSE stream of benchmark events (backlog replayed on connect)
 *   GET  /api/statement  on-chain best-execution statement for the last run's Wallet B
 *   GET  /api/tape       mainnet TCA tape (runs/tape-latest.json)
 * Static: the built Arena (dist/).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { fetchReceipts, medianRate, summarize, testnetFeeds, testnetSources } from "@bestex/sdk";
import { runBenchmark } from "@bestex/lab/bench";
import type { BenchEvent, RunRecord, Scenario } from "@bestex/lab/bench/types";
import { runtime } from "@bestex/lab/context";
import { loadDeployment } from "@bestex/lab/deployment";
import { tokenBook } from "@bestex/lab/tokens";

const HERE = dirname(new URL(import.meta.url).pathname);
const ROOT = join(HERE, "../../../..");
const DIST = join(HERE, "../../dist");
const PORT = Number(process.env.PORT ?? 8787);

const app = new Hono();
const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x)));
const readJson = <T>(p: string): T | null => (existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : null);

// ---- live run broadcast
let current: { events: BenchEvent[]; running: boolean } = { events: [], running: false };
const listeners = new Set<(e: BenchEvent) => void>();
const broadcast = (e: BenchEvent) => {
  current.events.push(e);
  for (const l of listeners) l(e);
};

app.get("/api/state", (c) => {
  let deployment = null;
  try {
    const d = loadDeployment();
    deployment = {
      createdAt: d.createdAt,
      contracts: d.contracts,
      tokens: { tUSDC: d.tokens.tUSDC.sac, tBTC: d.tokens.tBTC.sac },
      venues: { v1: { ...d.venues.v1, pool: d.pools.v1 }, v2: { ...d.venues.v2, pool: d.pools.v2 } },
    };
  } catch {
    /* no local deployment: replay-only */
  }
  return c.json(json({ mode: deployment ? "live" : "replay", deployment, latestRun: readJson<RunRecord>(join(ROOT, "runs/latest.json")), running: current.running }));
});

let oracleCache: { at: number; body: unknown } | null = null;
app.get("/api/oracle", async (c) => {
  if (oracleCache && Date.now() - oracleCache.at < 20_000) return c.json(oracleCache.body as object);
  try {
    const { chain } = runtime();
    const { rate, readings } = await medianRate(chain, testnetSources(true), testnetFeeds("BTC", true), testnetFeeds("USDC", true));
    const rates = readings.filter((r) => r.fresh).map((r) => Number(r.rate));
    const body = json({
      btcUsdc: Number(rate) / 1e14,
      spreadBps: rates.length > 1 ? Math.round(((Math.max(...rates) - Math.min(...rates)) / Math.min(...rates)) * 10_000) : 0,
      readings: readings.map((r) => ({ label: r.label, fresh: r.fresh, rate: Number(r.rate) / 1e14, ageS: Number.isFinite(r.ageS) ? r.ageS : -1 })),
      at: new Date().toISOString(),
    });
    oracleCache = { at: Date.now(), body };
    return c.json(body);
  } catch (e) {
    return c.json({ error: (e as Error).message }, 503);
  }
});

app.post("/api/run", async (c) => {
  if (current.running) return c.json({ error: "a run is already in progress" }, 409);
  const body = (await c.req.json().catch(() => ({}))) as { scenarios?: Scenario[] };
  current = { events: [], running: true };
  runBenchmark({ scenarios: body.scenarios, onEvent: broadcast })
    .catch((e) => broadcast({ type: "error", message: (e as Error).message }))
    .finally(() => {
      current.running = false;
    });
  return c.json({ started: true });
});

app.get("/api/events", (c) =>
  streamSSE(c, async (stream) => {
    const send = (e: BenchEvent) => stream.writeSSE({ event: e.type, data: JSON.stringify(json(e)) });
    for (const e of current.events) await send(e);
    const l = (e: BenchEvent) => void send(e);
    listeners.add(l);
    const ping = setInterval(() => void stream.writeSSE({ event: "ping", data: "{}" }), 15_000);
    await new Promise<void>((resolve) => stream.onAbort(() => resolve()));
    clearInterval(ping);
    listeners.delete(l);
  }),
);

app.get("/api/statement", async (c) => {
  try {
    const d = loadDeployment();
    const run = readJson<RunRecord>(join(ROOT, "runs/latest.json"));
    const account = c.req.query("account") ?? run?.wallets.B ?? d.wallets.B.account;
    const { chain } = runtime();
    return c.json(json(summarize(account, await fetchReceipts(chain, d.contracts.executor, account), tokenBook(d))));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 503);
  }
});

app.get("/api/tape", (c) => c.json(readJson(join(ROOT, "runs/tape-latest.json")) ?? { error: "no tape yet — run `pnpm tape`" }));
app.get("/runs/latest.json", (c) => c.json(readJson(join(ROOT, "runs/latest.json")) ?? {}));

if (existsSync(DIST)) {
  app.use("/*", serveStatic({ root: DIST }));
  app.get("*", (c) => c.html(readFileSync(join(DIST, "index.html"), "utf8")));
}

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`Bestex Arena → http://localhost:${info.port}${existsSync(DIST) ? "" : "  (API only — run \`pnpm --filter @bestex/arena build\` for the UI)"}`);
});
