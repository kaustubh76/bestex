import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { AttackCard, Banner, Feed, OracleQuorum, StepDrawer, WalletColumn } from "./components/Panels";
import { HowItWorks, StatementView, TapeView } from "./components/Views";
import { cards, initialRun, reduce, score, type OracleSnapshot, type Scenario, type Step } from "./model";
import { fetchState, replay, startLive, subscribe, type ServerState } from "./source";

type Tab = "arena" | "statement" | "tape" | "how";
const EXPLORER = "https://stellar.expert/explorer/testnet";
const MAX_DEV_BPS = 150;

export function App() {
  const [server, setServer] = useState<ServerState | null>(null);
  const [run, dispatch] = useReducer(reduce, initialRun);
  const [liveOracle, setLiveOracle] = useState<OracleSnapshot | null>(null);
  const [selected, setSelected] = useState<Step | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [tab, setTab] = useState<Tab>("arena");
  const [error, setError] = useState<string | null>(null);
  const cancelReplay = useRef<() => void>(() => {});

  useEffect(() => {
    fetchState()
      .then((s) => {
        setServer(s);
        if (s.latestRun) dispatch({ type: "done", run: s.latestRun });
        if (s.running) dispatch({ type: "reset" });
      })
      .catch((e) => setError(String(e)));
    return subscribe((e) => dispatch(e));
  }, []);

  useEffect(() => {
    if (server?.mode !== "live") return;
    const load = () => fetch("/api/oracle").then((r) => r.json()).then((o) => !o.error && setLiveOracle(o)).catch(() => {});
    load();
    const t = setInterval(load, 20_000);
    return () => clearInterval(t);
  }, [server?.mode]);

  const go = useCallback(
    async (only?: Scenario[]) => {
      setError(null);
      setTab("arena");
      if (server?.mode === "live") {
        dispatch({ type: "reset" });
        try {
          await startLive(only);
        } catch (e) {
          setError((e as Error).message);
        }
      } else if (server?.latestRun) {
        cancelReplay.current();
        dispatch({ type: "reset" });
        cancelReplay.current = replay(server.latestRun, dispatch, only, only ? 1 : 1.6);
      }
    },
    [server],
  );

  const running = run.status === "running";
  const sc = useMemo(() => score(run.steps), [run.steps]);
  const cs = useMemo(() => cards(run.steps, run.phase), [run.steps, run.phase]);
  const oracle = running || server?.mode !== "live" ? run.oracle ?? liveOracle : liveOracle ?? run.oracle;
  const wallets = run.run?.wallets ?? server?.latestRun?.wallets;

  return (
    <div className="page">
      <header className="hero">
        <h1>SAME AGENT · SAME POISON · SAME FUNDS</h1>
        <p>Wallet crash-tests check <em>who</em> gets paid. Bestex checks <em>what price</em> you got.</p>
      </header>

      <div className="window">
        <div className="window__bar">
          <span className="tl tl--r" /><span className="tl tl--y" /><span className="tl tl--g" />
          <span className="window__url">bestex.arena · Stellar testnet</span>
          <nav className="tabs" aria-label="Views">
            {(["arena", "statement", "tape", "how"] as Tab[]).map((t) => (
              <button key={t} className={`tab ${tab === t ? "tab--on" : ""}`} onClick={() => setTab(t)}>
                {{ arena: "Arena", statement: "Statement", tape: "Mainnet tape", how: "How it works" }[t]}
              </button>
            ))}
          </nav>
          <span className={`mode mode--${server?.mode ?? "replay"}`} title={server?.mode === "live" ? "Runs execute on Stellar testnet from this machine" : "Replays a recorded testnet run; every tx link is live"}>
            {server?.mode === "live" ? "● LIVE · testnet" : "● REPLAY · recorded testnet run"}
          </span>
        </div>

        {tab === "arena" && (
          <div className="arena">
            <WalletColumn side="A" keptPct={sc.aKeptPct} account={wallets?.A} explorer={EXPLORER} />
            <div className="center">
              <div className="cards">
                {cs.map((c) => <AttackCard key={c.id} card={c} disabled={running} onRun={() => go([c.id])} />)}
              </div>
              <button className={`run ${running ? "run--busy" : ""}`} onClick={() => go()} disabled={running || !server}>
                {running ? <><span className="spinner" /> {run.phase}</> : <>▶&nbsp; RUN ALL ATTACKS</>}
              </button>
              {error && <div className="error">{error}</div>}
              <div className="lower">
                <OracleQuorum oracle={oracle} maxDevBps={MAX_DEV_BPS} />
                <Feed steps={run.steps} explorer={EXPLORER} showAll={showAll} follow={running} onToggle={() => setShowAll(!showAll)} onSelect={setSelected} />
              </div>
              <Banner score={sc} />
            </div>
            <WalletColumn side="B" keptPct={sc.bKeptPct} account={wallets?.B} explorer={EXPLORER} />
          </div>
        )}
        {tab === "statement" && <StatementView run={run.run ?? server?.latestRun ?? null} explorer={EXPLORER} />}
        {tab === "tape" && <TapeView />}
        {tab === "how" && <HowItWorks />}
      </div>

      <footer className="foot">
        Every feed row is a Stellar testnet transaction or an authorization check. <b>⛓ REJECTED</b> = a failed transaction recorded in the ledger.
        {run.run && <> Last run {new Date(run.run.finishedAt ?? run.run.startedAt).toLocaleString()} · BTC/USDC {run.run.oracle.btcUsdc.toFixed(2)}.</>}
        {" "}<a href="https://github.com/kaustubh76/bestex" target="_blank" rel="noreferrer">github.com/kaustubh76/bestex</a>
      </footer>
      <StepDrawer step={selected} explorer={EXPLORER} onClose={() => setSelected(null)} />
    </div>
  );
}
