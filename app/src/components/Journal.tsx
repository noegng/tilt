import { explorerTxUrl } from "@tilt/client";
import { clock, usd } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

const ICON = { ok: "✓", refused: "×", info: "•", error: "!" } as const;

export function Journal({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  return (
    <section className="card journal">
      <h2>Journal</h2>
      {!tilt.snap?.mandate && tilt.journal.length > 0 && (
        <p className="muted">Activity saved in this browser. The demo network currently shows no active mandate for this wallet.</p>
      )}
      <Stats tilt={tilt} />
      {tilt.journal.length === 0 ? <p className="muted">Your orders, refusals and settings will appear here, with their transaction.</p> : null}
      <ol>
        {tilt.journal.map((e) => (
          <li key={e.id} className={`entry ${e.kind}`}>
            <span className="icon">{ICON[e.kind]}</span>
            <div>
              <div className="entry-title">
                {e.title}
                {e.kind === "refused" && e.by ? <span className="tag">{e.by === "tilt" ? "refused by the Tilt program" : "refused by Phoenix"}</span> : null}
              </div>
              {e.detail ? <div className="entry-detail">{e.detail}</div> : null}
              <div className="entry-meta">
                {clock(e.at)}
                {e.signature ? (
                  <>
                    {", "}
                    <a href={explorerTxUrl(e.signature, cfg.rpcUrl)} target="_blank" rel="noreferrer">
                      view transaction
                    </a>
                  </>
                ) : null}
              </div>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The record, read on-chain: what the trader did, and what the mandate stopped. */
function Stats({ tilt }: { tilt: Tilt }) {
  const s = tilt.stats;
  if (!s || (s.closes === 0 && s.refused.leverage + s.refused.dayLocked + s.refused.coolingOff === 0)) return null;
  const refusedTotal = s.refused.leverage + s.refused.dayLocked + s.refused.coolingOff + s.refused.other;
  const parts = [
    s.refused.leverage ? `${s.refused.leverage} over your leverage` : "",
    s.refused.dayLocked ? `${s.refused.dayLocked} at the daily loss threshold` : "",
    s.refused.coolingOff ? `${s.refused.coolingOff} while cooling off` : "",
  ].filter(Boolean);
  return (
    <div className="stats">
      {s.closes > 0 ? (
        <div className="kpis">
          <div>
            <span className="muted">Realized</span>
            <strong className={`num ${s.realizedUsd < 0 ? "bad" : "good"}`}>{usd(s.realizedUsd)}</strong>
          </div>
          <div>
            <span className="muted">Win rate</span>
            <strong className="num">
              {Math.round((s.wins / s.closes) * 100)}% <span className="muted small">of {s.closes}</span>
            </strong>
          </div>
          <div>
            <span className="muted">Avg win and loss</span>
            <strong className="num small">
              {s.avgWinUsd !== null ? <span className="good">{usd(s.avgWinUsd)}</span> : "—"} /{" "}
              {s.avgLossUsd !== null ? <span className="bad">{usd(s.avgLossUsd)}</span> : "—"}
            </strong>
          </div>
        </div>
      ) : null}
      <div className="small muted">
        {s.stopHits ? `${s.stopHits} stop${s.stopHits > 1 ? "s" : ""} hit, ` : ""}
        {s.takeProfits ? `${s.takeProfits} take-profit${s.takeProfits > 1 ? "s" : ""}, ` : ""}
        {s.limitFills ? `${s.limitFills} limit fill${s.limitFills > 1 ? "s" : ""}, ` : ""}
        {s.cooldowns ? `${s.cooldowns} cooling-off pause${s.cooldowns > 1 ? "s" : ""}, ` : ""}
        read from your mandate’s transactions on-chain
      </div>
      {refusedTotal > 0 ? (
        <div className="saved small">
          Tilt refused <strong>{refusedTotal}</strong> order{refusedTotal > 1 ? "s" : ""}
          {parts.length ? `: ${parts.join(", ")}` : ""}. Each would have added risk past a limit you set cold.
        </div>
      ) : null}
    </div>
  );
}
