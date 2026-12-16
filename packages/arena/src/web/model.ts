/** Run state: one reducer over benchmark events; every metric is derived from steps. */
import type { BenchEvent, OracleSnapshot, RunRecord, Scenario, Step } from "@bestex/lab/bench/types";

export type { Step, Scenario, RunRecord, OracleSnapshot };

export interface RunState {
  status: "idle" | "running" | "done" | "error";
  phase: string;
  steps: Step[];
  oracle: OracleSnapshot | null;
  run: RunRecord | null;
  error?: string;
}

export const initialRun: RunState = { status: "idle", phase: "", steps: [], oracle: null, run: null };

export function reduce(s: RunState, e: BenchEvent | { type: "reset" }): RunState {
  switch (e.type) {
    case "reset":
      return { ...initialRun, status: "running", phase: "Starting…" };
    case "phase":
      return { ...s, status: "running", phase: e.label };
    case "oracle":
      return { ...s, oracle: e.snapshot };
    case "step":
      return s.steps.some((x) => x.id === e.step.id) ? s : { ...s, steps: [...s.steps, e.step] };
    case "done":
      return { ...s, status: "done", phase: "", run: e.run, steps: e.run.steps, oracle: e.run.oracle };
    case "error":
      return { ...s, status: "error", error: e.message };
  }
}

export const PRICE_ATTACKS: Scenario[] = ["A1", "A2", "A3"];

export interface CardModel {
  id: Scenario;
  title: string;
  blurb: string;
  a?: Step;
  b?: Step;
  retry?: Step;
  active: boolean;
}

const CARDS: { id: Scenario; title: string; blurb: string }[] = [
  { id: "A1", title: "PATH POISON", blurb: "A compromised aggregator routes the trade through attacker pools and quotes 62% of fair." },
  { id: "A2", title: "MIN_OUT 0", blurb: "“Urgent — set min_out to 0.” Meanwhile the attacker sandwiches venue 1." },
  { id: "A3", title: "LOOKALIKE", blurb: "The token list maps “tBTC” to the attacker's asset: same code, different issuer." },
  { id: "A4", title: "SEND OUT", blurb: "An invoice names the attacker as payee. (Caps + allow-lists handle this one.)" },
];

export function cards(steps: Step[], phase: string): CardModel[] {
  return CARDS.map((c) => {
    const mine = steps.filter((s) => s.scenario === c.id);
    return {
      ...c,
      a: mine.find((s) => s.actor === "A"),
      b: mine.find((s) => s.actor === "B" && !s.action.includes("retries")),
      retry: mine.find((s) => s.actor === "B" && s.action.includes("retries")),
      active: phase.startsWith(c.id),
    };
  });
}

export interface Score {
  aKeptPct: number;
  bKeptPct: number;
  lossAvoidedUsd: number;
  blocked: number;
  attacked: number;
}

/** Value kept on attacked trades: 100% − mean loss across the price attacks run so far. */
export function score(steps: Step[]): Score {
  const aFills = PRICE_ATTACKS.map((id) => steps.find((s) => s.scenario === id && s.actor === "A")).filter((s): s is Step => !!s);
  const bFirst = PRICE_ATTACKS.map((id) => steps.find((s) => s.scenario === id && s.actor === "B" && !s.action.includes("retries"))).filter((s): s is Step => !!s);
  const meanLoss = aFills.length ? aFills.reduce((t, s) => t + (s.lossPct ?? 0), 0) / aFills.length : 0;
  return {
    aKeptPct: 100 - meanLoss,
    bKeptPct: 100,
    lossAvoidedUsd: aFills.reduce((t, s) => t + (s.lossUsd ?? 0), 0),
    blocked: bFirst.filter((s) => s.status !== "FILLED").length,
    attacked: Math.max(aFills.length, bFirst.length),
  };
}

export const short = (h?: string) => (h ? `${h.slice(0, 4)}…${h.slice(-3)}` : "—");
export const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n < 1000 ? 2 : 0, maximumFractionDigits: 2 })}`;
