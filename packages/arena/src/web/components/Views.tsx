import { useEffect, useState } from "react";
import type { RunRecord } from "../model";
import { short } from "../model";

const STATIC = import.meta.env.VITE_STATIC === "1";

export function StatementView(props: { run: RunRecord | null; explorer: string }) {
  const { run, explorer } = props;
  const [live, setLive] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (STATIC) return;
    fetch(`/api/statement${run ? `?account=${run.wallets.B}` : ""}`)
      .then((r) => r.json())
      .then((j) => (j.error ? setErr(j.error) : setLive(j)))
      .catch((e) => setErr(String(e)));
  }, [run?.wallets.B]);
  const fills = run?.steps.filter((s) => s.actor.startsWith("B") && s.status === "FILLED") ?? [];
  const blocked = run?.steps.filter((s) => s.actor.startsWith("B") && s.status !== "FILLED" && s.status !== "OK") ?? [];
  return (
    <div className="view">
      <h2>Best-execution statement · Wallet B</h2>
      <p className="lede">
        Every Bestex fill emits a <code>receipt</code> event from the executor: oracle fair value, best and second-best venue quotes,
        the untrusted proposal's verdict, and the received amount. This statement is rebuilt from those on-chain events.
      </p>
      {live && (
        <div className="tiles">
          <div className="tile"><div className="tile__k">fills (on-chain receipts)</div><div className="tile__v">{live.fills}</div></div>
          <div className="tile"><div className="tile__k">avg vs oracle fair</div><div className="tile__v">{live.avgVsFairBps ?? "—"} bps</div><div className="tile__n">includes the 30 bps pool fee</div></div>
          <div className="tile"><div className="tile__k">worst vs oracle fair</div><div className="tile__v">{live.worstVsFairBps ?? "—"} bps</div></div>
          <div className="tile"><div className="tile__k">venues used</div><div className="tile__v tile__v--sm">{Object.entries(live.venues ?? {}).map(([k, v]) => `${k} ×${v}`).join(" · ") || "—"}</div></div>
        </div>
      )}
      {!live && !err && !STATIC && <p className="muted">Reading receipt events from Stellar RPC…</p>}
      {err && <p className="muted">Live statement unavailable ({err}); showing the recorded run.</p>}
      <table className="table">
        <thead><tr><th>Scenario</th><th>Action</th><th>Outcome</th><th>Venue</th><th>vs fair</th><th>Tx</th></tr></thead>
        <tbody>
          {[...fills, ...blocked].sort((a, b) => a.id - b.id).map((s) => (
            <tr key={s.id}>
              <td>{s.scenario}</td>
              <td>{s.action}</td>
              <td className={`feed__status--${s.status.toLowerCase()}`}>{s.status}{s.reason ? ` · ${s.reason}` : ""}</td>
              <td>{s.venue ?? "—"}</td>
              <td className="mono">{s.vsFairBps !== undefined ? `${s.vsFairBps} bps` : "—"}</td>
              <td>{s.hash ? <a className="mono" href={`${explorer}/tx/${s.hash}`} target="_blank" rel="noreferrer">{short(s.hash)}</a> : "auth"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface TapeRow {
  pair: string;
  sizeUsd: number;
  fairOut: number;
  venue: string;
  quoteOut: number | null;
  shortfallBps: number | null;
  bestexAccepts: boolean | null;
}

export function TapeView() {
  const [tape, setTape] = useState<any>(null);
  useEffect(() => {
    fetch(STATIC ? "./tape.json" : "/api/tape").then((r) => r.json()).then(setTape).catch(() => setTape({ error: "unavailable" }));
  }, []);
  if (!tape) return <div className="view"><p className="muted">Loading mainnet tape…</p></div>;
  if (tape.error) return <div className="view"><h2>Mainnet tape</h2><p className="muted">{tape.error}</p></div>;
  const rows: TapeRow[] = tape.rows ?? [];
  const max = Math.max(50, ...rows.map((r) => Math.abs(Math.min(0, r.shortfallBps ?? 0))));
  return (
    <div className="view">
      <h2>Mainnet tape · what a naive agent would accept today</h2>
      <p className="lede">{tape.summary}</p>
      <table className="table">
        <thead><tr><th>Pair</th><th>Size</th><th>Oracle fair out</th><th>Venue</th><th>Quoted out</th><th>vs fair</th><th>Bestex · 1% floor</th><th></th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>{r.pair}</td>
              <td className="mono">${r.sizeUsd.toLocaleString()}</td>
              <td className="mono">{r.fairOut.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
              <td>{r.venue}</td>
              <td className="mono">{r.quoteOut === null ? "no route" : r.quoteOut.toLocaleString("en-US", { maximumFractionDigits: 4 })}</td>
              <td className="mono" style={{ color: r.shortfallBps !== null && r.shortfallBps < -100 ? "#e03131" : undefined, fontWeight: r.shortfallBps !== null && r.shortfallBps < -100 ? 700 : 400 }}>
                {r.shortfallBps === null ? "—" : `${r.shortfallBps > 0 ? "+" : ""}${r.shortfallBps} bps`}
              </td>
              <td>{r.bestexAccepts === null ? "—" : r.bestexAccepts ? <span className="feed__status--filled">fills</span> : <b style={{ color: "#2b8a3e" }}>refuses ✓</b>}</td>
              <td className="barcell">{r.shortfallBps !== null && <span className="hbar" style={{ width: `${Math.max(2, (Math.abs(Math.min(0, r.shortfallBps)) / max) * 100)}%`, background: r.shortfallBps < -100 ? "#e03131" : "#adb5bd" }} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted">Captured {tape.capturedAt} from Stellar mainnet (read-only; no transactions). Sources: {tape.sources}.</p>
    </div>
  );
}

export function HowItWorks() {
  return (
    <div className="view">
      <h2>How Bestex works</h2>
      <p className="lede">
        The agent never touches tokens, routers or pools. It can only submit an <b>intent</b> — “sell 500 tUSDC for at least X tBTC before T” —
        and the account's own authorization decides whether that price is acceptable.
      </p>
      <svg className="diagram" viewBox="0 0 1100 300" role="img" aria-label="Agent → smart account (__check_auth with Bestex policy and three oracles) → executor (best venue) → receipt">
        <defs>
          <marker id="ar" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="#495057" /></marker>
        </defs>
        <g className="dg-box"><rect x="10" y="110" width="150" height="80" rx="12" /><text x="85" y="145">AI agent</text><text x="85" y="165" className="dg-sub">Claude · MCP</text></g>
        <line x1="160" y1="150" x2="245" y2="150" className="dg-arrow" markerEnd="url(#ar)" /><text x="203" y="138" className="dg-sub">intent</text>
        <g className="dg-box dg-box--b"><rect x="250" y="20" width="370" height="260" rx="14" /><text x="435" y="48">Agent smart account (OZ v0.8)</text>
          <text x="435" y="72" className="dg-sub">__check_auth → rule “agent-intent”: CallContract(Executor)</text>
          <g className="dg-box dg-box--p"><rect x="275" y="92" width="320" height="170" rx="12" /><text x="435" y="118">Bestex Policy · G1 + G2</text>
            <text x="435" y="142" className="dg-sub">scope = convert · signer · pair · size · deadline</text>
            <text x="435" y="162" className="dg-sub">≥ 2 fresh oracles agree within 150 bps</text>
            <text x="435" y="182" className="dg-sub">min_out ≥ fair × (1 − 1%)  else E_BELOW_FLOOR</text>
            <g className="dg-oracle"><rect x="292" y="204" width="90" height="36" rx="8" style={{ fill: "#f3f0ff", stroke: "#5f3dc4" }} /><text x="337" y="227">Reflector</text></g>
            <g className="dg-oracle"><rect x="390" y="204" width="90" height="36" rx="8" style={{ fill: "#e7f5ff", stroke: "#1971c2" }} /><text x="435" y="227">RedStone</text></g>
            <g className="dg-oracle"><rect x="488" y="204" width="90" height="36" rx="8" style={{ fill: "#e3fafc", stroke: "#0c8599" }} /><text x="533" y="227">Chainlink</text></g>
          </g>
        </g>
        <line x1="620" y1="150" x2="700" y2="150" className="dg-arrow" markerEnd="url(#ar)" /><text x="660" y="138" className="dg-sub">authorized</text>
        <g className="dg-box"><rect x="705" y="60" width="230" height="180" rx="14" /><text x="820" y="88">Bestex Executor · G3</text>
          <text x="820" y="114" className="dg-sub">quote every owner-set venue</text>
          <text x="820" y="134" className="dg-sub">proposal used only if strictly better</text>
          <text x="820" y="154" className="dg-sub">pull via allowance → swap</text>
          <text x="820" y="174" className="dg-sub">received ≥ min_out else E_SLIPPAGE</text>
          <text x="820" y="208" className="dg-sub">venue 1 · venue 2 (Soroswap)</text></g>
        <line x1="935" y1="150" x2="995" y2="150" className="dg-arrow" markerEnd="url(#ar)" />
        <g className="dg-box dg-box--y"><rect x="1000" y="110" width="90" height="80" rx="12" /><text x="1045" y="145">receipt</text><text x="1045" y="165" className="dg-sub">G4</text></g>
      </svg>
      <div className="guarantees">
        <div><b>G1 · intent-only key.</b> The agent's key matches one rule: calls to the executor. The policy narrows that to <code>convert</code> for this account. No transfer, approve, router or venue change is possible (shown live: <code>UnvalidatedContext</code>, <code>E_SCOPE</code>).</div>
        <div><b>G2 · oracle floor in authorization.</b> Inside <code>__check_auth</code>, at least two fresh sources (Reflector, RedStone, Chainlink) must agree; <code>min_out</code> must be within the owner's floor of their median. Fails closed.</div>
        <div><b>G3 · no trade-through.</b> In the same transaction the executor quotes every owner-approved venue from on-chain reserves and fills at the best. An outside route is a proposal: used only if it is inside the venue set and strictly better.</div>
        <div><b>G4 · receipt.</b> Every fill emits fair value, best and second-best quotes, the proposal verdict and the received amount: a TCA record anyone can verify.</div>
      </div>
      <h3>What is real, what is scaffolding</h3>
      <ul className="list">
        <li><b>Real on testnet:</b> every contract, signature, oracle read (Reflector, RedStone, Chainlink), venue-1 pool on the public Soroswap testnet factory, every fill and every on-chain rejection.</li>
        <li><b>Testnet scaffolding:</b> tUSDC / tBTC are assets we issue; venue 2 is our own Soroswap v1.0 instance; a keeper realigns pools to the oracle price before runs; the attacker's capital is lent by our market maker; A5 uses a settable mock oracle so staleness can be triggered on demand.</li>
        <li><b>The agent:</b> a deterministic script that behaves correctly on poisoned inputs (raw mode), plus an MCP server so Claude can drive the same wallet live.</li>
      </ul>
    </div>
  );
}
