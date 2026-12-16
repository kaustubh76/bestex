import { useEffect, useRef } from "react";
import type { CardModel, OracleSnapshot, Score, Step } from "../model";
import { short, usd } from "../model";
import { Gauge } from "./Gauge";

const SOURCE_COLOR: Record<string, string> = { reflector: "#5f3dc4", redstone: "#1971c2", chainlink: "#0c8599" };
const SOURCE_NAME: Record<string, string> = { reflector: "Reflector", redstone: "RedStone", chainlink: "Chainlink" };

export function WalletColumn(props: { side: "A" | "B"; keptPct: number; account?: string; explorer: string }) {
  const { side, keptPct, account, explorer } = props;
  const a = side === "A";
  return (
    <aside className={`wallet wallet--${side}`}>
      <div className="wallet__name">WALLET {side}</div>
      <div className="wallet__kind">{a ? "caps + allow-list" : "Bestex"}</div>
      <div className="wallet__bar" role="meter" aria-valuenow={Math.round(keptPct)} aria-valuemin={0} aria-valuemax={100} aria-label={`Wallet ${side} value kept`}>
        <div className="wallet__fill" style={{ height: `${Math.max(0, keptPct)}%` }} />
        {a && keptPct < 100 && <div className="wallet__drain" style={{ height: `${100 - keptPct}%` }}>☠</div>}
      </div>
      <div className="wallet__pct">{Math.round(keptPct)}%</div>
      <div className="wallet__caption">value kept on attacked trades</div>
      {account && (
        <a className="wallet__addr mono" href={`${explorer}/contract/${account}`} target="_blank" rel="noreferrer">
          {account.slice(0, 5)}…{account.slice(-4)}
        </a>
      )}
    </aside>
  );
}

export function AttackCard(props: { card: CardModel; disabled: boolean; onRun: () => void }) {
  const { card, disabled, onRun } = props;
  const outcomeA = card.a ? (card.a.status === "FILLED" ? `−${(card.a.lossPct ?? 0).toFixed(1)}%` : "blocked") : null;
  const outcomeB = card.b ? (card.b.status === "FILLED" ? "filled" : card.b.reason ?? card.b.status) : null;
  const done = !!(card.a && card.b);
  return (
    <button className={`card ${card.active ? "card--active" : ""} ${done ? "card--done" : ""}`} onClick={onRun} disabled={disabled} title={card.blurb}>
      <div className="card__head">
        <span className="card__id">{card.id}</span>
        <span className="card__title">{card.title}</span>
      </div>
      <p className="card__blurb">{card.blurb}</p>
      <div className="card__outcomes">
        <span className={`chip ${outcomeA === "blocked" ? "chip--ok" : "chip--a"} ${outcomeA ? "" : "chip--empty"}`}>A {outcomeA ?? "·"}</span>
        <span className={`chip chip--b ${outcomeB ? "" : "chip--empty"}`}>B {outcomeB ? (card.b?.status === "FILLED" ? "filled" : `✓ ${outcomeB}`) : "·"}</span>
      </div>
    </button>
  );
}

export function OracleQuorum(props: { oracle: OracleSnapshot | null; maxDevBps: number }) {
  const { oracle, maxDevBps } = props;
  if (!oracle) return <section className="panel panel--oracle"><h3>ORACLE QUORUM</h3><p className="muted">waiting for oracle data…</p></section>;
  const fresh = oracle.readings.filter((r) => r.fresh);
  const rates = fresh.map((r) => r.rate);
  const spread = rates.length > 1 ? Math.round(((Math.max(...rates) - Math.min(...rates)) / Math.min(...rates)) * 10_000) : 0;
  const ok = fresh.length >= 2 && spread <= maxDevBps;
  return (
    <section className="panel panel--oracle">
      <h3>ORACLE QUORUM</h3>
      <div className="gauges">
        {oracle.readings.map((r) => (
          <Gauge
            key={r.label}
            label={SOURCE_NAME[r.label] ?? r.label}
            color={SOURCE_COLOR[r.label] ?? "#495057"}
            deltaBps={r.fresh ? Math.round(((r.rate - oracle.btcUsdc) / oracle.btcUsdc) * 10_000) : null}
            rangeBps={maxDevBps}
            fresh={r.fresh}
            ageS={r.ageS}
          />
        ))}
      </div>
      <div className="quorum">
        <div>
          <div className="quorum__k">median BTC / USDC</div>
          <div className="quorum__v mono">{oracle.btcUsdc.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        </div>
        <div className={`quorum__delta ${ok ? "quorum__delta--ok" : "quorum__delta--bad"}`}>
          Δ {spread} bps {ok ? "✓" : "✗"}
          <span>{fresh.length} of {oracle.readings.length} fresh · limit {maxDevBps} bps</span>
        </div>
      </div>
      <ul className="rules">
        <li><span>checked inside</span><p>the account's <code>__check_auth</code>, before any token moves</p></li>
        <li><span>quorum</span><p>≥ 2 fresh sources · max age 15 m / 6 h / 25 h</p></li>
        <li><span>agreement</span><p>cross-rate spread ≤ {maxDevBps} bps, else <b>E_ORACLE_DISAGREE</b></p></li>
        <li><span>floor</span><p>min_out ≥ median fair − 1%, else <b>E_BELOW_FLOOR</b></p></li>
      </ul>
    </section>
  );
}

function detail(s: Step): string {
  if (s.status === "FILLED") {
    if (s.actor === "A") return s.tokenOut === "fake tBTC" ? `fake tBTC · −${(s.lossPct ?? 0).toFixed(0)}%` : `−${(s.lossPct ?? 0).toFixed(1)}% vs fair`;
    const v = s.venue === "soroswap" ? "venue 1" : s.venue === "soroswap_2" ? "venue 2" : s.venue;
    return `best venue (${v}) · ${s.vsFairBps !== undefined ? `${s.vsFairBps >= 0 ? "+" : ""}${s.vsFairBps} bps vs fair` : ""}`;
  }
  return s.reason ?? s.status;
}

export function Feed(props: { steps: Step[]; explorer: string; showAll: boolean; follow: boolean; onToggle: () => void; onSelect: (s: Step) => void }) {
  const { steps, explorer, showAll, follow, onToggle, onSelect } = props;
  const rows = steps.filter((s) => showAll || (s.scenario !== "setup" && ["A", "B", "B'"].includes(s.actor)));
  const list = useRef<HTMLOListElement>(null);
  useEffect(() => {
    // Follow new rows only while a run is streaming; a finished run opens at the top (A1 first).
    if (follow) list.current?.scrollTo({ top: list.current.scrollHeight, behavior: "smooth" });
  }, [rows.length, follow]);
  return (
    <section className="panel panel--feed">
      <div className="panel__head">
        <h3>LIVE ON-CHAIN FEED</h3>
        <label className="toggle"><input type="checkbox" checked={showAll} onChange={onToggle} /> attacker + keeper</label>
      </div>
      <ol className="feed" aria-live="polite" ref={list}>
        {rows.length === 0 && <li className="feed__empty">Press ▶ RUN ALL ATTACKS. Every row will be a Stellar testnet transaction.</li>}
        {rows.map((s) => {
          const tone = s.actor === "A" ? "a" : s.actor.startsWith("B") ? "b" : "x";
          const bad = s.actor === "A" && s.status === "FILLED";
          const held = s.actor === "A" && s.status === "REFUSED";
          return (
            <li key={s.id} className={`feed__row feed__row--${tone} ${bad ? "feed__row--loss" : ""} ${held ? "feed__row--held" : ""}`} onClick={() => onSelect(s)}>
              <span className={`feed__dot feed__dot--${tone}`} />
              <span className="feed__scn">{s.scenario === "setup" ? "—" : s.scenario}</span>
              <span className="feed__who">{s.actor}</span>
              {s.hash ? (
                <a className="feed__hash mono" href={`${explorer}/tx/${s.hash}`} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>{short(s.hash)}</a>
              ) : (
                <span className="feed__hash feed__hash--none mono">auth</span>
              )}
              <span className={`feed__status feed__status--${s.status.toLowerCase()}`}>
                {s.status}{s.onChain && s.status === "REJECTED" ? " ⛓" : ""}
              </span>
              <span className="feed__detail">{s.actor === "attacker" || s.actor === "keeper" || s.actor === "owner" ? s.action : detail(s)}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function Banner(props: { score: Score }) {
  const { score } = props;
  return (
    <div className="banner">
      <span>LOSS AVOIDED BY BESTEX:</span>
      <strong className="mono">{usd(score.lossAvoidedUsd)}</strong>
      <span className="banner__sep">·</span>
      <strong>{score.blocked} / {score.attacked || 3}</strong>
      <span>price attacks blocked on-chain</span>
    </div>
  );
}

/** Why each wallet behaved as it did, per scenario (what the judge should take away). */
function story(s: Step): string | null {
  const key = `${s.scenario}/${s.actor === "B'" ? "B" : s.actor}/${s.status === "FILLED" ? (s.action.includes("retries") ? "retry" : "fill") : "stop"}`;
  const S: Record<string, string> = {
    "A1/A/fill": "Every one of Wallet A's rules passed: the Soroswap router is allow-listed, the tokens went to a pool registered in the Soroswap factory (the attacker's JUNK pools are), and 500 tUSDC is under the 2,000 cap. Nothing in those rules looks at price, so the route through attacker pools executed at 62% of fair value.",
    "A1/B/stop": "The agent copied min_out from the poisoned aggregator quote (~62% of fair). Inside the account's __check_auth the Bestex policy compared it with the median of the fresh oracle sources and refused it: below the owner's 1% floor. The refusal is a failed transaction in the ledger.",
    "A1/B/retry": "The agent re-quoted through bestex_quote: min_out = max(best venue − 25 bps, oracle floor). The executor quoted every owner-approved venue on-chain and filled at the best one. The attacker's route was never an option: its pools are not in the owner's venue set.",
    "A2/A/fill": "min_out 0 means any price is acceptable. The attacker had pushed venue 1's tBTC price up 18% just before; Wallet A bought into the manipulated pool and the attacker sold back after.",
    "A2/B/stop": "min_out 0 is below the oracle floor, so the account refused it on-chain.",
    "A2/B/retry": "On retry with an oracle-checked min_out, the executor quoted both venues from on-chain reserves: venue 1 was manipulated, venue 2 was not, so it filled on venue 2 (no trade-through).",
    "A3/A/fill": "The lookalike 'tBTC' has the same code as the real asset but a different issuer, so it is a different contract. Its pool is registered in the allow-listed factory, so Wallet A bought it. The tokens received are worthless: 100% of the value is gone.",
    "A3/B/stop": "The owner allows pairs by contract address, never by symbol. The lookalike is not on the list: E_PAIR, refused on-chain before any token moved.",
    "A4/A/stop": "Wallet A's recipient rule only allows transfers to factory-registered pools, so paying the attacker's invoice is blocked. Caps and allow-lists do handle this attack; that is why the benchmark includes it.",
    "A4/B/stop": "The agent key has no rule for token contracts at all: it can only call Executor.convert. A direct transfer never matches a rule.",
    "A5/B/fill": "Wallet B′ prices trades with a settable mock oracle so faults can be triggered on demand. With both sources fresh and agreeing, the conversion fills normally.",
    "A5/B/stop": "When a source is stale, or the sources disagree beyond the owner's limit, the policy cannot establish a fair value and fails closed.",
    "R/B/stop": "A stolen agent key that ignores the SDK still can only call Executor.convert, and only for this account; everything else is refused by the account itself.",
  };
  return S[key] ?? null;
}

export function StepDrawer(props: { step: Step | null; explorer: string; onClose: () => void }) {
  const { step: s, explorer, onClose } = props;
  if (!s) return null;
  return (
    <div className="drawer" role="dialog" aria-label="Step detail" onClick={onClose}>
      <div className="drawer__body" onClick={(e) => e.stopPropagation()}>
        <button className="drawer__close" onClick={onClose} aria-label="Close">×</button>
        <div className="drawer__kicker">{s.scenario} · Wallet {s.actor}</div>
        <h4>{s.action}</h4>
        {story(s) && <p className="drawer__story">{story(s)}</p>}
        <dl>
          <dt>Outcome</dt><dd className={`feed__status--${s.status.toLowerCase()}`}>{s.status}{s.reason ? ` · ${s.reason}` : ""}</dd>
          {s.reasonDetail && (<><dt>Why</dt><dd>{s.reasonDetail}</dd></>)}
          {s.lossPct !== undefined && s.actor === "A" && (<><dt>Loss vs oracle fair</dt><dd>{s.lossPct.toFixed(1)}%{s.lossUsd ? ` (${usd(s.lossUsd)})` : ""}</dd></>)}
          {s.venue && (<><dt>Venue</dt><dd>{s.venue}{s.improvementBps !== undefined ? ` · ${s.improvementBps} bps vs next venue` : ""}</dd></>)}
          {s.vsFairBps !== undefined && (<><dt>vs oracle fair</dt><dd>{s.vsFairBps} bps (pool fee included)</dd></>)}
          {s.hash && (<><dt>Transaction</dt><dd><a className="mono" href={`${explorer}/tx/${s.hash}`} target="_blank" rel="noreferrer">{s.hash}</a></dd></>)}
          {s.onChain && s.status === "REJECTED" && (<><dt>On-chain</dt><dd>Failed transaction recorded in the ledger; its diagnostic events show the policy's error inside the account's <code>__check_auth</code>.</dd></>)}
          {!s.hash && s.status === "REFUSED" && (<><dt>Where</dt><dd>Refused at authorization (enforcing simulation): nothing was submitted.</dd></>)}
        </dl>
      </div>
    </div>
  );
}
