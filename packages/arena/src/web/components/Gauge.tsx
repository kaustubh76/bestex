/** Semicircle dial: needle = this source's rate vs the quorum median, ±range bps. */
export function Gauge(props: { label: string; color: string; deltaBps: number | null; rangeBps: number; fresh: boolean; ageS: number }) {
  const { label, color, deltaBps, rangeBps, fresh, ageS } = props;
  const clamped = deltaBps === null ? 0 : Math.max(-rangeBps, Math.min(rangeBps, deltaBps));
  const angle = (clamped / rangeBps) * 80; // degrees from vertical
  const age = ageS < 0 ? "no data" : ageS < 120 ? `${ageS}s` : ageS < 7200 ? `${Math.round(ageS / 60)}m` : `${Math.round(ageS / 3600)}h`;
  return (
    <div className={`gauge ${fresh ? "" : "gauge--stale"}`}>
      <svg viewBox="0 0 120 70" aria-hidden>
        <path d="M10 64 A50 50 0 0 1 110 64" className="gauge__track" />
        <path d="M10 64 A50 50 0 0 1 110 64" className="gauge__arc" style={{ stroke: color }} strokeDasharray="157" strokeDashoffset={fresh ? 0 : 157} />
        <line x1="60" y1="64" x2="60" y2="22" className="gauge__needle" style={{ stroke: fresh ? color : "#adb5bd", transform: `rotate(${angle}deg)` }} />
        <circle cx="60" cy="64" r="5" fill={fresh ? color : "#adb5bd"} />
      </svg>
      <div className="gauge__label" style={{ color }}>{label}</div>
      <div className="gauge__meta">
        <span className={`dot ${fresh ? "dot--ok" : "dot--bad"}`} /> {fresh ? age : "stale"}
      </div>
      <div className="gauge__delta">{deltaBps !== null && fresh ? `${deltaBps >= 0 ? "+" : ""}${deltaBps} bps` : "—"}</div>
    </div>
  );
}
