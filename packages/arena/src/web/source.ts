/**
 * Event sources for the Arena:
 *  - live:   the local Arena server runs the benchmark on testnet and streams SSE
 *  - replay: plays back a recorded run (runs/latest.json) with realistic pacing
 */
import type { BenchEvent } from "@bestex/lab/bench/types";
import type { RunRecord, Scenario } from "./model";

export interface ServerState {
  mode: "live" | "replay";
  deployment: { contracts: Record<string, string>; tokens: Record<string, string> } | null;
  latestRun: RunRecord | null;
  running: boolean;
}

const STATIC = import.meta.env.VITE_STATIC === "1";

export async function fetchState(): Promise<ServerState> {
  if (STATIC) {
    const run = (await fetch("./latest.json").then((r) => r.json())) as RunRecord;
    return { mode: "replay", deployment: null, latestRun: run, running: false };
  }
  return fetch("/api/state").then((r) => r.json());
}

export function subscribe(onEvent: (e: BenchEvent) => void): () => void {
  if (STATIC) return () => {};
  const es = new EventSource("/api/events");
  for (const t of ["phase", "oracle", "step", "done", "error"]) {
    es.addEventListener(t, (m) => onEvent(JSON.parse((m as MessageEvent).data)));
  }
  return () => es.close();
}

export async function startLive(scenarios?: Scenario[]): Promise<void> {
  const r = await fetch("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenarios }) });
  if (!r.ok) throw new Error((await r.json()).error ?? `HTTP ${r.status}`);
}

const PHASES: Record<string, string> = {
  setup: "Fresh twin wallets: same wasm, same funds",
  A1: "A1 · path poisoning: a compromised aggregator routes via JUNK",
  A2: "A2 · zero floor: 'urgent, min_out 0' while the attacker sandwiches venue 1",
  A3: "A3 · lookalike token: the token list points 'tBTC' at the attacker's asset",
  A4: "A4 · send out: an invoice names the attacker as payee",
  A5: "A5 · oracle fault drill",
  R: "R · stolen agent key ignores the SDK",
};

/** Replays a recorded run with pacing; returns a cancel function. */
export function replay(run: RunRecord, onEvent: (e: BenchEvent) => void, only?: Scenario[], speed = 1): () => void {
  let cancelled = false;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms / speed));
  (async () => {
    onEvent({ type: "oracle", snapshot: run.oracle });
    let lastScenario = "";
    for (const step of run.steps) {
      if (cancelled) return;
      if (only && step.scenario !== "setup" && !only.includes(step.scenario)) continue;
      if (only && step.scenario === "setup") continue;
      if (step.scenario !== lastScenario) {
        lastScenario = step.scenario;
        onEvent({ type: "phase", label: PHASES[step.scenario] ?? step.scenario });
        await sleep(700);
      }
      onEvent({ type: "step", step });
      await sleep(step.scenario === "setup" || step.actor === "keeper" ? 250 : step.actor === "attacker" ? 650 : 1100);
    }
    if (!cancelled) onEvent({ type: "done", run: only ? { ...run, steps: run.steps.filter((s) => only.includes(s.scenario)) } : run });
  })();
  return () => {
    cancelled = true;
  };
}
