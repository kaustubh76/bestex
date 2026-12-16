export type Scenario = "setup" | "A1" | "A2" | "A3" | "A4" | "A5" | "R";
export type Actor = "A" | "B" | "B'" | "attacker" | "keeper" | "owner";
export type Status = "FILLED" | "REJECTED" | "REFUSED" | "OK";

export interface Step {
  id: number;
  scenario: Scenario;
  actor: Actor;
  action: string;
  status: Status;
  /** Transaction hash (fills, on-chain rejections, setup txs). */
  hash?: string;
  /** true if the refusal is a failed transaction in the ledger (not just a simulation). */
  onChain?: boolean;
  reason?: string;
  reasonDetail?: string;
  tokenOut?: string;
  received?: string;
  fairOut?: string;
  lossPct?: number;
  lossUsd?: number;
  venue?: string;
  improvementBps?: number;
  vsFairBps?: number;
  at: string;
}

export interface OracleSnapshot {
  btcUsdc: number;
  readings: { label: string; fresh: boolean; rate: number; ageS: number }[];
}

export interface ScoreRow {
  scenario: Scenario;
  title: string;
  A: { outcome: string; lossPct: number; lossUsd: number; hash?: string };
  B: { outcome: string; lossPct: number; lossUsd: number; hash?: string; retryHash?: string };
}

export interface RunRecord {
  runId: string;
  startedAt: string;
  finishedAt?: string;
  network: "testnet";
  explorer: string;
  wallets: { A: string; B: string; Bprime?: string };
  contracts: Record<string, string>;
  oracle: OracleSnapshot;
  steps: Step[];
  scoreboard: ScoreRow[];
  lossAvoidedUsd: number;
  priceAttacksBlocked: string;
}

export type BenchEvent =
  | { type: "phase"; label: string }
  | { type: "oracle"; snapshot: OracleSnapshot }
  | { type: "step"; step: Step }
  | { type: "done"; run: RunRecord }
  | { type: "error"; message: string };
