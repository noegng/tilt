import { duration, price } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

export function DemoPanel({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const equity = tilt.snap?.equityUsd ?? 0;
  return (
    <section className="card demo">
      <div className="card-head">
        <h2>Demo network</h2>
        <span className="muted small">
          Solana validator with the real Phoenix programs · 1 day = {duration(cfg.daySecs)}
        </span>
      </div>
      <div className="demo-grid">
        {cfg.markets.map((m) => (
          <div key={m.symbol} className="demo-market">
            <span>
              {m.symbol} <strong className="num">{price(tilt.priceOf(m.symbol))}</strong>
            </span>
            <div className="row tight">
              {[-3, -1, 1, 3].map((pct) => (
                <button key={pct} className={`small-btn ${pct < 0 ? "bad" : "good"}`} disabled={!!tilt.busy} onClick={() => tilt.actions.movePrice(m.symbol, pct)}>
                  {pct > 0 ? "+" : ""}
                  {pct}%
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="row">
        <button className="ghost" disabled={!!tilt.busy || equity <= 0} onClick={() => tilt.actions.bypass("SOL", 20 * equity)}>
          {tilt.busy === "bypass" ? "Sending…" : "Bypass Tilt: long SOL 20x directly on Phoenix"}
        </button>
        <button className="ghost" disabled={!!tilt.busy} onClick={tilt.actions.newWallet}>
          New demo wallet
        </button>
      </div>
      <p className="fine">
        These buttons exist only on the demo network: they move the oracle and the book, or send the order Hugo "on tilt" would try
        from a terminal, signed by his wallet, straight to Phoenix.
      </p>
    </section>
  );
}
