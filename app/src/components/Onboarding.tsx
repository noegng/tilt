import { useState } from "react";
import { duration } from "../lib/format.ts";
import { ONBOARD_DEPOSIT_USDC, type Tilt } from "../useTilt.ts";

export function Onboarding({ tilt }: { tilt: Tilt }) {
  const cfg = tilt.cfg!;
  const [levX, setLevX] = useState(5);
  const [lossPct, setLossPct] = useState(3);
  const [markets, setMarkets] = useState<string[]>(["SOL", "BTC"]);
  const busy = tilt.busy === "onboard";
  const toggle = (s: string) => setMarkets((m) => (m.includes(s) ? m.filter((x) => x !== s) : [...m, s]));
  const demoDay = cfg.daySecs !== 86_400;

  const submit = () =>
    tilt.actions.onboard({
      maxLeverageX100: Math.round(levX * 100),
      maxDailyLossBps: Math.round(lossPct * 100),
      loosenDelaySecs: cfg.daySecs,
      markets: cfg.markets.filter((m) => markets.includes(m.symbol)).map((m) => m.assetId),
    });

  return (
    <div className="onboarding">
      <section className="hero">
        <p className="eyebrow">Mandat de risque pour les perps Phoenix, sur Solana</p>
        <h1>
          Tu fixes tes limites <em>à froid</em>
          <br />
          Le programme les fait respecter à chaud
        </h1>
        <p className="lede">
          Après une perte, on monte le levier « pour se refaire ». Tilt met tes règles dans un programme Solana qui possède
          ton compte Phoenix : un ordre hors de ton mandat est refusé on-chain, même si tu passes par un terminal. Fermer et
          retirer restent toujours possibles.
        </p>
      </section>

      <section className="card mandate-form">
        <h2>Mon mandat</h2>
        <label className="field">
          <span>
            Levier maximum <strong>{levX}x</strong>
          </span>
          <input type="range" min={1} max={20} step={1} value={levX} onChange={(e) => setLevX(Number(e.target.value))} />
        </label>
        <label className="field">
          <span>
            Perte maximale par jour <strong>{lossPct.toLocaleString("fr-FR")} %</strong>
          </span>
          <input type="range" min={1} max={10} step={0.5} value={lossPct} onChange={(e) => setLossPct(Number(e.target.value))} />
        </label>
        <div className="field">
          <span>Marchés autorisés</span>
          <div className="chips">
            {cfg.markets.map((m) => (
              <button key={m.symbol} type="button" className={`chip ${markets.includes(m.symbol) ? "on" : ""}`} onClick={() => toggle(m.symbol)}>
                {m.symbol}-PERP
              </button>
            ))}
          </div>
        </div>
        <p className="note">
          Assouplir une règle prendra effet après <strong>1 jour</strong>
          {demoDay ? ` (${duration(cfg.daySecs)} sur ce réseau de démo, où un jour dure ${duration(cfg.daySecs)})` : ""}.
          Resserrer s'applique tout de suite.
        </p>
        <button className="primary big" disabled={busy || markets.length === 0} onClick={submit}>
          {busy ? "Signature et dépôt…" : `Signer mon mandat et déposer ${ONBOARD_DEPOSIT_USDC.toLocaleString("fr-FR")} USDC`}
        </button>
        <p className="fine">
          Une seule signature : crée ton mandat on-chain, convertit {ONBOARD_DEPOSIT_USDC.toLocaleString("fr-FR")} USDC factices en
          collatéral Phoenix et les dépose sur ton compte Phoenix, qui appartient au programme Tilt. Wallet de démo intégré : la clé
          reste dans ton navigateur.
        </p>
      </section>
    </div>
  );
}
