import { useState } from "react";
import { lev, price, qty, usd } from "../lib/format.ts";
import type { Tilt } from "../useTilt.ts";

export function AccountCard({ tilt }: { tilt: Tilt }) {
  const s = tilt.snap!;
  const [amount, setAmount] = useState(500);
  return (
    <section className="card">
      <div className="card-head">
        <h2>Compte</h2>
        <span className="muted small">lu par Hawkeye, le moteur de risque de Phoenix</span>
      </div>
      <div className="kpis">
        <div>
          <span className="muted">Équité</span>
          <strong className="num">{usd(s.equityUsd, Math.abs(s.equityUsd) >= 100 ? 0 : 2)}</strong>
        </div>
        <div>
          <span className="muted">PnL latent</span>
          <strong className={`num ${s.pnlUsd < 0 ? "bad" : s.pnlUsd > 0 ? "good" : ""}`}>{usd(s.pnlUsd, Math.abs(s.pnlUsd) >= 100 ? 0 : 2)}</strong>
        </div>
        <div>
          <span className="muted">Exposition</span>
          <strong className="num">{usd(s.notionalUsd, 0)}</strong>
        </div>
        <div>
          <span className="muted">Levier</span>
          <strong className="num">{lev(s.leverageX100)}</strong>
        </div>
      </div>
      <div className="wallet-line muted small">
        Wallet : {usd(s.walletUsdc, 0)} USDC · {usd(s.walletPhoenix, 0)} en collatéral Phoenix · retirable maintenant :{" "}
        {usd(s.withdrawableUsd)}
      </div>
      <div className="row">
        <button className="ghost" disabled={!!tilt.busy || s.withdrawableUsd <= 0} onClick={tilt.actions.withdrawAll}>
          {tilt.busy === "withdraw" ? "Retrait…" : "Retirer vers mon wallet"}
        </button>
      </div>
      <div className="row">
        <input className="num-input" type="number" min={10} step={50} value={amount} onChange={(e) => setAmount(Number(e.target.value))} />
        <button className="ghost" disabled={!!tilt.busy || amount <= 0 || amount > s.walletUsdc} onClick={() => tilt.actions.deposit(amount)}>
          {tilt.busy === "deposit" ? "Dépôt…" : "Déposer (USDC)"}
        </button>
      </div>
      <p className="fine">Tilt ne bloque jamais ton argent, seulement ta prise de risque. Phoenix garde un dépôt ~150 slots avant de le laisser ressortir.</p>
    </section>
  );
}

export function Positions({ tilt }: { tilt: Tilt }) {
  const s = tilt.snap!;
  if (s.positions.length === 0) {
    return (
      <section className="card">
        <h2>Positions</h2>
        <p className="muted">Aucune position ouverte.</p>
      </section>
    );
  }
  return (
    <section className="card">
      <h2>Positions</h2>
      <div className="table-wrap">
      <table className="table">
        <thead>
          <tr>
            <th>Marché</th>
            <th>Taille</th>
            <th>Entrée</th>
            <th>Mark</th>
            <th>PnL</th>
            <th>Liquidation</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {s.positions.map((p) => (
            <tr key={p.market.symbol}>
              <td>
                <span className={`side ${p.size > 0 ? "long" : "short"}`}>{p.size > 0 ? "Long" : "Short"}</span> {p.market.symbol}
              </td>
              <td className="num">{qty(Math.abs(p.size), p.market.baseLotDecimals)}</td>
              <td className="num">{price(p.entryUsd)}</td>
              <td className="num">{price(p.markUsd)}</td>
              <td className={`num ${p.pnlUsd < 0 ? "bad" : "good"}`}>{usd(p.pnlUsd)}</td>
              <td className="num">{p.liquidationUsd ? price(p.liquidationUsd) : "—"}</td>
              <td>
                <button className="small-btn" disabled={!!tilt.busy} onClick={() => tilt.actions.close(p)}>
                  {tilt.busy === `close-${p.market.symbol}` ? "…" : "Fermer"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </section>
  );
}
