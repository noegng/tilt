import { duration, price } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

export function DemoPanel({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const equity = tilt.snap?.equityUsd ?? 0;
  return (
    <section className="card demo">
      <div className="card-head">
        <h2>Réseau de démo</h2>
        <span className="muted small">
          validateur Solana avec les vrais programmes Phoenix · 1 jour = {duration(cfg.daySecs)}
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
                  {pct} %
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
      <div className="row">
        <button className="ghost" disabled={!!tilt.busy || equity <= 0} onClick={() => tilt.actions.bypass("SOL", 20 * equity)}>
          {tilt.busy === "bypass" ? "Envoi…" : "Contourner Tilt : long SOL 20x en direct chez Phoenix"}
        </button>
        <button className="ghost" disabled={!!tilt.busy} onClick={tilt.actions.newWallet}>
          Nouveau wallet de démo
        </button>
      </div>
      <p className="fine">
        Ces boutons n'existent que sur le réseau de démo : ils bougent l'oracle et le carnet, ou envoient l'ordre que Hugo « en tilt »
        tenterait depuis un terminal, signé par son wallet, directement chez Phoenix.
      </p>
    </section>
  );
}
