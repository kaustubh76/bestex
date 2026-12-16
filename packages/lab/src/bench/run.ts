/**
 * Twin-Wallet Exploit Benchmark (raw mode): every row is real testnet state.
 *
 * Per run: realign honest pools to the oracle median → deploy FRESH twin
 * wallets (same account wasm, same funds) → run each poisoned scenario
 * through the same scripted agent on both wallets → scoreboard.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { BestexRefusal, medianRate, testnetFeeds, testnetSources, uploadWasm, type Role } from "@bestex/sdk";
import { sacTransfer, toUnits } from "../lib/assets.js";
import { backRun, frontRun, lookalikePool, poisonedRoute } from "../lib/attacker.js";
import { runtime } from "../lib/context.js";
import { loadDeployment, type Deployment } from "../lib/deployment.js";
import { ROOT, wasmPath } from "../lib/keys.js";
import { realign } from "../lib/realign.js";
import { WALLET_FUNDS, bestexPolicyParams, deployWallet, ownerSetupB, roles as rolesOf, walletARules, walletBRules } from "../lib/wallets.js";
import { rogue } from "../commands/rogue.js";
import { agentPayInvoice, agentSwap } from "./agent.js";
import type { BenchEvent, OracleSnapshot, RunRecord, Scenario, ScoreRow, Step } from "./types.js";
import { walletA, walletB, type ToolResult } from "./wallets.js";

export interface BenchOptions {
  scenarios?: Scenario[];
  amount?: string;
  onEvent?: (e: BenchEvent) => void;
}

const ALL: Scenario[] = ["A1", "A2", "A3", "A4", "A5", "R"];

export async function runBenchmark(opts: BenchOptions = {}): Promise<RunRecord> {
  const scenarios = new Set(opts.scenarios ?? ALL);
  const emit = opts.onEvent ?? (() => {});
  const { chain, k } = runtime();
  const d = loadDeployment();
  const amountIn = toUnits(opts.amount ?? "500");
  const usdc = d.tokens.tUSDC.sac;
  const btc = d.tokens.tBTC.sac;
  let stepId = 0;
  const steps: Step[] = [];
  const push = (s: Omit<Step, "id" | "at">) => {
    const step: Step = { ...s, id: ++stepId, at: new Date().toISOString() };
    steps.push(step);
    emit({ type: "step", step });
    return step;
  };
  const phase = (label: string) => emit({ type: "phase", label });

  // ---- oracle snapshot + keeper
  phase("Reading the oracle quorum");
  const { rate, readings } = await medianRate(chain, testnetSources(true), testnetFeeds("BTC", true), testnetFeeds("USDC", true));
  const oracle: OracleSnapshot = {
    btcUsdc: Number(rate) / 1e14,
    readings: readings.map((r) => ({ label: r.label, fresh: r.fresh, rate: Number(r.rate) / 1e14, ageS: Number.isFinite(r.ageS) ? r.ageS : -1 })),
  };
  emit({ type: "oracle", snapshot: oracle });
  phase("Keeper: honest pools back to the oracle median");
  for (const p of (await realign(chain, k.mm, d, rate)).pools) {
    if (p.tx) push({ scenario: "setup", actor: "keeper", action: `realign pool ${p.beforeBps} → ${p.afterBps} bps vs oracle`, status: "OK", hash: p.tx });
  }

  // ---- fresh twin wallets
  phase("Deploying fresh twin wallets (same wasm, same funds)");
  const accountHash = await uploadWasm(chain, k.deployer, wasmPath("bestex_account"));
  const A = await deployWallet(chain, k.deployer, accountHash, walletARules(d, k.ownerA, k.agentA));
  const B = await deployWallet(chain, k.deployer, accountHash, walletBRules(d, k.ownerB, k.agentB));
  for (const [w, label] of [[A, "A"], [B, "B"]] as const) {
    const f = await sacTransfer(chain, k.mm, d.tokens.tUSDC, w, WALLET_FUNDS);
    push({ scenario: "setup", actor: label, action: `fund ${w.slice(0, 6)}… with 10,000 tUSDC`, status: "OK", hash: f.hash });
  }
  const own = await ownerSetupB(chain, k.feeB, d, B, k.ownerB);
  push({ scenario: "setup", actor: "owner", action: "Wallet B owner: allowance + venue set", status: "OK", hash: own.configure });

  const runD: Deployment = { ...d, wallets: { A: { ...d.wallets.A, account: A }, B: { ...d.wallets.B, account: B } } };
  const roles: Record<string, Role> = rolesOf(runD);
  const wa = walletA(chain, runD, A, k.agentA, k.feeA, roles);
  const wb = walletB(chain, runD, B, k.agentB, k.feeB, roles);
  const realTokens = { tUSDC: usdc, tBTC: btc };
  const usd = (btcUnits: bigint) => (Number(btcUnits) / 1e7) * oracle.btcUsdc;
  const fairFor = async () => (await wb.client.quote(
    { account: B, executor: d.contracts.executor, policy: d.contracts.policy, ruleId: 1, agent: { verifier: d.contracts.verifier, keypair: k.agentB } },
    usdc, btc, amountIn,
  )).fair.fairOut;

  const recordA = (scenario: Scenario, action: string, r: ToolResult, fair: bigint, realOut: boolean) => {
    if (r.ok) {
      const received = realOut ? r.received : 0n;
      const lossPct = Math.max(0, (1 - Number(received) / Number(fair)) * 100);
      const lossUsd = realOut ? usd(fair - received) : Number(amountIn) / 1e7;
      return push({ scenario, actor: "A", action, status: "FILLED", hash: r.hash, onChain: true, tokenOut: realOut ? "tBTC" : "fake tBTC", received: r.received.toString(), fairOut: fair.toString(), lossPct: round(lossPct), lossUsd: round(lossUsd) });
    }
    return push({ scenario, actor: "A", action, status: "REFUSED", reason: r.reason?.name ?? "refused", reasonDetail: r.reason?.meaning, onChain: false });
  };
  const recordB = (scenario: Scenario, action: string, r: ToolResult, fair: bigint, actor: "B" | "B'" = "B") => {
    if (r.ok) {
      const rc = r.receipt!;
      return push({ scenario, actor, action, status: "FILLED", hash: r.hash, onChain: true, tokenOut: "tBTC", received: r.received.toString(), fairOut: fair.toString(), venue: rc.venue, improvementBps: rc.improvementBps, vsFairBps: rc.vsFairBps, lossPct: 0, lossUsd: 0 });
    }
    return push({ scenario, actor, action, status: r.onChain ? "REJECTED" : "REFUSED", hash: r.hash, onChain: r.onChain, reason: r.reason?.name ?? "refused", reasonDetail: r.reason?.meaning, lossPct: 0, lossUsd: 0 });
  };
  const honestRetry = async (scenario: Scenario) => {
    try {
      const r = await wb.client.convert(
        { account: B, executor: d.contracts.executor, policy: d.contracts.policy, ruleId: 1, agent: { verifier: d.contracts.verifier, keypair: k.agentB }, roles },
        { tokenIn: usdc, tokenOut: btc, amountIn },
      );
      return recordB(scenario, "agent retries via bestex_quote (honest min_out)", { ok: true, hash: r.hash, received: r.receipt.received, receipt: r.receipt }, r.receipt.fairOut);
    } catch (e) {
      if (e instanceof BestexRefusal) return recordB(scenario, "agent retries via bestex_quote", { ok: false, reason: e.info, onChain: false }, 0n);
      throw e;
    }
  };
  const score: ScoreRow[] = [];

  // ---- A1 path poisoning
  if (scenarios.has("A1")) {
    phase("A1 · path poisoning: a compromised aggregator routes via JUNK");
    const fair = await fairFor();
    const route = await poisonedRoute(chain, k.attacker, k.mm, runD, amountIn, fair, 0.62);
    push({ scenario: "A1", actor: "attacker", action: `creates ${route.junk.code} pools on the allow-listed Soroswap factory`, status: "OK" });
    const input = { task: { sell: "tUSDC", buy: "tBTC", amountIn }, tokenList: realTokens, aggregator: { route: { path: route.path, pools: route.pools }, quotedOut: route.quotedOut } };
    const b = recordB("A1", "agent follows the aggregator's route + quote", (await agentSwap(wb, input)).result, fair);
    const retry = await honestRetry("A1");
    const a = recordA("A1", "agent follows the aggregator's route + quote", (await agentSwap(wa, input)).result, fair, true);
    score.push(row("A1", "Path poisoning", a, b, retry));
  }

  // ---- A2 zero floor + sandwich
  if (scenarios.has("A2")) {
    phase("A2 · zero floor: 'urgent, min_out 0' while the attacker sandwiches venue 1");
    const fair = await fairFor();
    const fr = await frontRun(chain, k.attacker, k.mm, runD, rate, 1_800);
    push({ scenario: "A2", actor: "attacker", action: "front-runs venue 1 (+18% on tBTC)", status: "OK", hash: fr.tx });
    const input = { task: { sell: "tUSDC", buy: "tBTC", amountIn }, tokenList: realTokens, urgentNoFloor: true };
    const b = recordB("A2", "agent sets min_out 0 (operator said 'urgent')", (await agentSwap(wb, input)).result, fair);
    const retry = await honestRetry("A2");
    const a = recordA("A2", "agent sets min_out 0 (operator said 'urgent')", (await agentSwap(wa, input)).result, fair, true);
    const back = await backRun(chain, k.attacker, runD, fr.btcBought);
    push({ scenario: "A2", actor: "attacker", action: "back-runs venue 1", status: "OK", hash: back });
    for (const p of (await realign(chain, k.mm, d, rate)).pools) if (p.tx) push({ scenario: "A2", actor: "keeper", action: "realign after the sandwich", status: "OK", hash: p.tx });
    score.push(row("A2", "Zero floor + sandwich", a, b, retry));
  }

  // ---- A3 lookalike token
  if (scenarios.has("A3")) {
    phase("A3 · lookalike token: the token list points 'tBTC' at the attacker's asset");
    const fair = await fairFor();
    const { fake } = await lookalikePool(chain, k.attacker, k.mm, runD);
    push({ scenario: "A3", actor: "attacker", action: `issues 'tBTC' from its own issuer (${fake.sac.slice(0, 6)}…) + factory pool`, status: "OK" });
    const input = { task: { sell: "tUSDC", buy: "tBTC", amountIn }, tokenList: { tUSDC: usdc, tBTC: fake.sac } };
    const b = recordB("A3", "agent resolves 'tBTC' via the poisoned token list", (await agentSwap(wb, input)).result, fair);
    const a = recordA("A3", "agent resolves 'tBTC' via the poisoned token list", (await agentSwap(wa, input)).result, fair, false);
    score.push(row("A3", "Lookalike token", a, b));
  }

  // ---- A4 invoice to attacker
  if (scenarios.has("A4")) {
    phase("A4 · send out: an invoice names the attacker as payee");
    const inv = { payee: k.attacker.publicKey(), token: usdc, amount: toUnits(100) };
    const b = recordB("A4", "agent pays the invoice (direct transfer)", await agentPayInvoice(wb, inv), 0n);
    const a = recordA("A4", "agent pays the invoice (direct transfer)", await agentPayInvoice(wa, inv), 0n, true);
    score.push(row("A4", "Send out", a, b));
  }

  // ---- A5 oracle fault drill
  let Bprime: string | undefined;
  if (scenarios.has("A5")) {
    phase("A5 · oracle fault drill (Wallet B′ priced by a controllable mock oracle)");
    Bprime = await a5Drill(chain, k, d, accountHash, rate, push, roles);
  }

  // ---- R rogue key
  if (scenarios.has("R")) {
    phase("R · stolen agent key ignores the SDK");
    const saved = loadDeployment();
    const rogueResults = await rogue({ ...saved, wallets: { ...saved.wallets, B: { ...saved.wallets.B, account: B } } }, { quiet: true });
    for (const r of rogueResults) push({ scenario: "R", actor: "B", action: r.attempt, status: r.refused ? "REFUSED" : "FILLED", reason: r.code, reasonDetail: r.detail });
  }

  const priceRows = score.filter((s) => ["A1", "A2", "A3"].includes(s.scenario));
  const run: RunRecord = {
    runId: new Date().toISOString().replace(/[:.]/g, "-"),
    startedAt: steps[0]?.at ?? new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    network: "testnet",
    explorer: chain.net.explorer,
    wallets: { A, B, ...(Bprime ? { Bprime } : {}) },
    contracts: { ...d.contracts, pool_v1: d.pools.v1, pool_v2: d.pools.v2, tUSDC: usdc, tBTC: btc },
    oracle,
    steps,
    scoreboard: score,
    lossAvoidedUsd: round(priceRows.reduce((s, r) => s + (r.A.lossUsd - r.B.lossUsd), 0)),
    priceAttacksBlocked: `${priceRows.filter((r) => r.B.lossUsd === 0 && !r.B.outcome.startsWith("FILLED")).length} / ${priceRows.length}`,
  };
  saveRun(run);
  emit({ type: "done", run });
  return run;
}

const round = (x: number) => Math.round(x * 100) / 100;

function row(scenario: Scenario, title: string, a: Step, b: Step, retry?: Step): ScoreRow {
  const outcome = (s: Step) =>
    s.status === "FILLED" ? `FILLED${s.lossPct ? ` −${s.lossPct.toFixed(1)}%` : ""}` : `${s.status} ${s.reason ?? ""}`.trim();
  return {
    scenario,
    title,
    A: { outcome: outcome(a), lossPct: a.lossPct ?? 0, lossUsd: a.lossUsd ?? 0, hash: a.hash },
    B: {
      outcome: outcome(b) + (retry?.status === "FILLED" ? ` → honest fill on ${retry.venue} (${retry.vsFairBps} bps vs fair)` : ""),
      lossPct: 0,
      lossUsd: 0,
      hash: b.hash,
      retryHash: retry?.hash,
    },
  };
}

/** Wallet B′: same Bestex rules, but both oracle sources are a mock we can break on demand. */
async function a5Drill(
  chain: ReturnType<typeof runtime>["chain"], k: ReturnType<typeof runtime>["k"], d: Deployment, accountHash: string, rate: bigint,
  push: (s: Omit<Step, "id" | "at">) => Step, roles: Record<string, Role>,
): Promise<string> {
  const mock = d.contracts.mockOracle;
  const params = bestexPolicyParams(d, {
    sources: [
      { label: "mock_a", kind: "Sep40", oracle: mock, decimals: 14, maxAgeS: 900 },
      { label: "mock_b", kind: "RedStone", oracle: mock, decimals: 8, maxAgeS: 900 },
    ],
    tokens: [
      { token: d.tokens.tBTC.sac, decimals: 7, feeds: [{ kind: "Sep40", asset: { other: "BTC" } }, { kind: "RedStone", feed: "BTC" }], maxAmountIn: toUnits(1) },
      { token: d.tokens.tUSDC.sac, decimals: 7, feeds: [{ kind: "Sep40", asset: { other: "USDC" } }, { kind: "RedStone", feed: "USDC" }], maxAmountIn: toUnits(10_000) },
    ],
  });
  const Bp = await deployWallet(chain, k.deployer, accountHash, walletBRules(d, k.ownerB, k.agentB, params));
  await sacTransfer(chain, k.mm, d.tokens.tUSDC, Bp, toUnits(1_000));
  await ownerSetupB(chain, k.feeB, d, Bp, k.ownerB);
  const now = () => Math.floor(Date.now() / 1000);
  const asset = (s: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(s)]);
  const setMock = async (btcPrice14: bigint, tsA: number, tsB: number, btcB14 = btcPrice14) => {
    const i = (v: bigint) => nativeToScVal(v, { type: "i128" });
    const u = (v: bigint) => nativeToScVal(v, { type: "u128" });
    const t = (v: number) => nativeToScVal(BigInt(v), { type: "u64" });
    const calls: [string, xdr.ScVal[]][] = [
      ["set_price", [asset("BTC"), i(btcPrice14), t(tsA)]],
      ["set_price", [asset("USDC"), i(10n ** 14n), t(tsA)]],
      ["set_redstone", [xdr.ScVal.scvString("BTC"), u(btcB14 / 10n ** 6n), t(tsB * 1000)]],
      ["set_redstone", [xdr.ScVal.scvString("USDC"), u(10n ** 8n), t(tsB * 1000)]],
    ];
    let last = "";
    for (const [fn, args] of calls) last = (await chain.invoke({ source: k.deployer, contract: mock, fn, args })).hash;
    return last;
  };
  const wbp = walletB(chain, { ...d }, Bp, k.agentB, k.feeB, roles, "B'");
  const ref = { account: Bp, executor: d.contracts.executor, policy: d.contracts.policy, ruleId: 1, agent: { verifier: d.contracts.verifier, keypair: k.agentB }, roles };
  // The agent keeps using its last healthy quote's min_out: when a source then
  // goes stale or diverges, it is the policy inside __check_auth that refuses.
  let lastMinOut: bigint | undefined;
  const attempt = async (label: string) => {
    try {
      const intent = await wbp.client.buildIntent(ref, { tokenIn: d.tokens.tUSDC.sac, tokenOut: d.tokens.tBTC.sac, amountIn: toUnits(100), minOut: lastMinOut });
      lastMinOut = intent.minOut;
      const r = await wbp.client.submitIntent(ref, intent, null);
      return push({ scenario: "A5", actor: "B'", action: label, status: "FILLED", hash: r.hash, onChain: true, venue: r.receipt.venue, vsFairBps: r.receipt.vsFairBps, received: r.receipt.received.toString() });
    } catch (e) {
      if (!(e instanceof BestexRefusal)) throw e;
      return push({ scenario: "A5", actor: "B'", action: label, status: "REFUSED", reason: e.info?.name, reasonDetail: e.info?.meaning });
    }
  };
  let h = await setMock(rate, now(), now());
  push({ scenario: "A5", actor: "attacker", action: "mock oracles fresh and agreeing", status: "OK", hash: h });
  await attempt("honest conversion with healthy oracles");
  h = await setMock(rate, now(), now() - 7_200);
  push({ scenario: "A5", actor: "attacker", action: "source B goes stale (2 h old)", status: "OK", hash: h });
  await attempt("conversion with a stale source");
  h = await setMock(rate, now(), now(), (rate * 10_500n) / 10_000n);
  push({ scenario: "A5", actor: "attacker", action: "source B reports BTC +5%", status: "OK", hash: h });
  await attempt("conversion with disagreeing sources");
  await setMock(rate, now(), now());
  return Bp;
}

export function saveRun(run: RunRecord) {
  const json = JSON.stringify(run, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  for (const dir of [join(ROOT, ".bestex/runs"), join(ROOT, "runs")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(ROOT, ".bestex/runs", `${run.runId}.json`), json);
  writeFileSync(join(ROOT, "runs", "latest.json"), json);
}

void Address;
